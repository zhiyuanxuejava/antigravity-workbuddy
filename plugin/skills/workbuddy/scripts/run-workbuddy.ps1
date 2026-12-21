#!/usr/bin/env pwsh
<#
.SYNOPSIS
  Windows PowerShell runner for the Antigravity x WorkBuddy (/workbuddy) workflow.
.DESCRIPTION
  Delegates implementation and review tasks to WorkBuddy (CodeBuddy Agent) over the
  local `codebuddy --serve` gateway and native ACP protocol (`/api/v1/acp` + SSE).
  Supports isolated persistent credentials (5.13+ CODEBUDDY_AUTH_FILE_PATH), cross-process
  exclusive state locking (status.json.write.lock), in-place resume, live hot-switching of
  model/effort/context-window/permission mode, multi-image pass-through (-Image), companion
  *.session_id tracking, write-lock queue fallback, and multi-conversation isolation.

  Subcommands:
    doctor / login / list-options / sync-options / list-projects / list-sessions /
    show-session / set-status / execute / review / resume / fork /
    init-shared / cleanup-worktree / cleanup
.EXAMPLE
  pwsh -NoProfile -File run-workbuddy.ps1 doctor
  pwsh -NoProfile -File run-workbuddy.ps1 execute C:\path\to\workspace C:\path\to\plan.md C:\path\to\last.md -ConvId conv-xxx
#>

[CmdletBinding()]
param(
  [Parameter(Mandatory = $true, Position = 0)]
  [ValidateSet("doctor", "login", "list-options", "sync-options", "list-projects", "list-sessions", "show-session", "set-status", "execute", "review", "resume", "fork", "init-shared", "cleanup-worktree", "cleanup")]
  [string]$Mode,

  [Parameter(Mandatory = $false, Position = 1)]
  [string]$WorkspaceDir = "",

  [Parameter(Mandatory = $false, Position = 2)]
  [string]$InputFile = "",

  [Parameter(Mandatory = $false, Position = 3)]
  [string]$OutputFile = "",

  [Parameter(Mandatory = $false)]
  [string]$Session = "",

  [Parameter(Mandatory = $false)]
  [string]$Model = "",

  [Parameter(Mandatory = $false)]
  [string]$Effort = "",

  [Parameter(Mandatory = $false)]
  [string]$ContextWindow = "",

  [Parameter(Mandatory = $false)]
  [string]$Status = "ready",

  [Parameter(Mandatory = $false)]
  [string]$Project = "",

  [Parameter(Mandatory = $false)]
  [string]$SessionTitle = "",

  [Parameter(Mandatory = $false)]
  [Alias("SyncRunId")]
  [string]$RunId = "",

  [Parameter(Mandatory = $false)]
  [string]$ConvId = "",

  [Parameter(Mandatory = $false)]
  [string]$Prompt = "",

  [Parameter(Mandatory = $false)]
  [string]$Base = "",

  [Parameter(Mandatory = $false)]
  [string[]]$Image = @(),

  [Parameter(Mandatory = $false)]
  [int]$Turns = 8,

  [Parameter(Mandatory = $false)]
  [int]$Limit = 12,

  [Parameter(Mandatory = $false)]
  [int]$Offset = 0,

  [Parameter(Mandatory = $false)]
  [string]$Schema = "",

  [Parameter(Mandatory = $false)]
  [int]$TimeoutSeconds = 1800,

  [Parameter(Mandatory = $false)]
  [int]$LoginWaitSeconds = 120,

  [switch]$All,
  [switch]$Unassigned,
  [switch]$Last,
  [switch]$Structured,
  [switch]$Worktree,
  [switch]$Adversarial,
  [switch]$DeleteBranch,
  [switch]$Force,
  [switch]$NoQueueOnLock,
  [switch]$ReadOnly,
  [switch]$KeepGateway,
  [switch]$EphemeralGateway,
  [switch]$Probe,
  [switch]$VerboseOutput
)

$ErrorActionPreference = "Stop"
$script:ScriptBound = @{} + $PSBoundParameters
$utf8NoBom = [System.Text.UTF8Encoding]::new($false)
$OutputEncoding = $utf8NoBom
try {
  [Console]::OutputEncoding = $utf8NoBom
} catch {}

# ---------------------------------------------------------------- 基础路径

$WbConfigDir = if ($env:WORKBUDDY_CONFIG_DIR) { $env:WORKBUDDY_CONFIG_DIR } else { Join-Path $HOME ".workbuddy" }
$StateRoot = if ($env:WORKBUDDY_STATE_DIR) { $env:WORKBUDDY_STATE_DIR } else { Join-Path $WbConfigDir "antigravity-workbuddy" }
$StatusFile = Join-Path $StateRoot "status.json"
$SkillDir = Split-Path -Parent (Split-Path -Parent $PSCommandPath)
$GwScript = Join-Path $SkillDir "scripts\wb-gateway.mjs"
$OptionsStart = "<!-- WORKBUDDY_LIVE_OPTIONS_START -->"
$OptionsEnd = "<!-- WORKBUDDY_LIVE_OPTIONS_END -->"

if (-not (Test-Path -LiteralPath $StateRoot)) {
  New-Item -ItemType Directory -Path $StateRoot -Force | Out-Null
}

# ---------------------------------------------------------------- 解析运行时

function Resolve-NodeBin {
  $candidates = @()
  if ($env:WORKBUDDY_NODE_BIN) { $candidates += $env:WORKBUDDY_NODE_BIN }
  if ($env:CODEBUDDY_NODE_BIN) { $candidates += $env:CODEBUDDY_NODE_BIN }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { $candidates += $cmd.Source }
  $wbNodeRoot = Join-Path $HOME ".workbuddy\binaries\node\versions"
  if (Test-Path -LiteralPath $wbNodeRoot -PathType Container) {
    Get-ChildItem -LiteralPath $wbNodeRoot -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object { $candidates += (Join-Path $_.FullName "node.exe") }
  }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "nodejs\node.exe") }
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe") }
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) {
      try {
        $v = (& $c --version 2>$null) -join ""
        if ($v -match "^v\d+\.") { return $c }
      } catch {}
    }
  }
  return ""
}

function Resolve-LongPath([string]$Path) {
  if (-not $Path) { return $Path }
  try {
    $full = [System.IO.Path]::GetFullPath($Path)
  } catch { return $Path }
  try {
    if (-not ("Win32.PathUtil" -as [type])) {
      Add-Type -Namespace Win32 -Name PathUtil -MemberDefinition @'
[DllImport("kernel32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
public static extern uint GetLongPathNameW(string shortPath, System.Text.StringBuilder longPath, uint bufferLength);
'@ -ErrorAction Stop
    }
    $sb = New-Object System.Text.StringBuilder 2048
    $len = [Win32.PathUtil]::GetLongPathNameW($full, $sb, 2048)
    if ($len -gt 0 -and $len -lt 2048) { return $sb.ToString().TrimEnd('\') }
  } catch {}
  return $full
}

function Resolve-WorkBuddyHome {
  if ($env:WORKBUDDY_HOME -and (Test-Path -LiteralPath $env:WORKBUDDY_HOME)) { return $env:WORKBUDDY_HOME }
  $cmd = Get-Command codebuddy -ErrorAction SilentlyContinue
  if ($cmd) {
    $src = $cmd.Source
    if ($src -match "^(.*?)\\(?:versions\\[^\\]+\\)?resources\\app\.asar\.unpacked\\cli\\bin\\codebuddy$") { return $Matches[1] }
  }
  $candidates = @()
  if ($env:LOCALAPPDATA) {
    $candidates += (Join-Path $env:LOCALAPPDATA "Programs\WorkBuddy")
    $candidates += (Join-Path $env:LOCALAPPDATA "Programs\workbuddy")
  }
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "WorkBuddy") }
  if (${env:ProgramFiles(x86)}) { $candidates += (Join-Path ${env:ProgramFiles(x86)} "WorkBuddy") }
  # Discover custom Windows installation paths from Uninstall registry entries.
  $regPaths = @(
    "HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\Microsoft\Windows\CurrentVersion\Uninstall\*",
    "HKLM:\Software\WOW6432Node\Microsoft\Windows\CurrentVersion\Uninstall\*"
  )
  foreach ($rp in $regPaths) {
    try {
      Get-ItemProperty -Path $rp -ErrorAction SilentlyContinue |
        Where-Object { $_.DisplayName -match "WorkBuddy" } |
        ForEach-Object {
          if ($_.InstallLocation) { $candidates += $_.InstallLocation.Trim('"') }
          foreach ($raw in @($_.DisplayIcon, $_.UninstallString)) {
            if (-not $raw) { continue }
            $p = ([string]$raw).Trim()
            if ($p.StartsWith('"')) { $p = ($p -split '"')[1] } else { $p = ($p -split ',')[0].Trim() }
            if ($p -match '\.exe$') { $p = Split-Path -Parent $p }
            if ($p) { $candidates += $p }
          }
        }
    } catch {}
  }
  # Fallback to running WorkBuddy process executable directory if available.
  try {
    Get-Process -Name "*WorkBuddy*" -ErrorAction SilentlyContinue | ForEach-Object {
      if ($_.Path) {
        $dir = Split-Path -Parent $_.Path
        if ($dir -match "^(.*?)\\versions\\[^\\]+$") { $candidates += $Matches[1] } else { $candidates += $dir }
      }
    }
  } catch {}
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c -PathType Container)) { return $c }
  }
  return ""
}

function Resolve-CliBin([string]$WbRoot) {
  if ($env:WORKBUDDY_CLI_BIN -and (Test-Path -LiteralPath $env:WORKBUDDY_CLI_BIN)) { return $env:WORKBUDDY_CLI_BIN }
  if ($WbRoot) {
    $versionsDir = Join-Path $WbRoot "versions"
    if (Test-Path -LiteralPath $versionsDir -PathType Container) {
      $verDirs = @(Get-ChildItem -LiteralPath $versionsDir -Directory -ErrorAction SilentlyContinue | Sort-Object {
        $v = $null
        if ([Version]::TryParse(($_.Name -replace '[^0-9.].*$', ''), [ref]$v)) { $v } else { [Version]"0.0.0.0" }
      } -Descending)
      foreach ($vd in $verDirs) {
        $vp = Join-Path $vd.FullName "resources\app.asar.unpacked\cli\bin\codebuddy"
        if (Test-Path -LiteralPath $vp) { return $vp }
      }
    }
    $p = Join-Path $WbRoot "resources\app.asar.unpacked\cli\bin\codebuddy"
    if (Test-Path -LiteralPath $p) { return $p }
  }
  $cmd = Get-Command codebuddy -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  return ""
}

$script:NodeBin = Resolve-NodeBin
$script:WbHome = Resolve-WorkBuddyHome
$script:CliBin = Resolve-CliBin $script:WbHome
$env:WORKBUDDY_HOME = $script:WbHome
if ($script:CliBin) { $env:WORKBUDDY_CLI_BIN = $script:CliBin }

# ---------------------------------------------------------------- 网关调用

function Invoke-Gw {
  param(
    [string[]]$GwArgs,
    [switch]$StreamProgress
  )
  if (-not $script:NodeBin) { throw "NODE_NOT_FOUND: 未找到可用的 node。" }
  if ($StreamProgress) {
    $stdoutLines = [System.Collections.Generic.List[string]]::new()
    $prevEap = $ErrorActionPreference
    $ErrorActionPreference = "Continue"
    try {
      & $script:NodeBin $GwScript @GwArgs 2>&1 | ForEach-Object {
        if ($_ -is [System.Management.Automation.ErrorRecord]) {
          $msg = $_.ToString().TrimEnd("`r", "`n")
          if ($msg -and $msg.StartsWith("==> [WorkBuddy]")) {
            Write-Output $msg
          }
        } else {
          [void]$stdoutLines.Add([string]$_)
        }
      }
      $code = $LASTEXITCODE
    } finally {
      $ErrorActionPreference = $prevEap
    }
    $text = ($stdoutLines -join "`n").Trim()
  } else {
    $raw = & $script:NodeBin $GwScript @GwArgs 2>$null
    $code = $LASTEXITCODE
    $text = ($raw | Out-String).Trim()
  }
  $obj = $null
  if ($text) {
    try { $obj = $text | ConvertFrom-Json } catch {}
  }
  return [pscustomobject]@{ code = $code; obj = $obj; text = $text }
}

function Get-PortInfo {
  $ports = @{}
  $cachePath = Join-Path $StateRoot "gateways.json"
  if (Test-Path -LiteralPath $cachePath) {
    try {
      $raw = Get-Content -LiteralPath $cachePath -Raw -Encoding UTF8 | ConvertFrom-Json
      foreach ($prop in $raw.PSObject.Properties) { $ports[$prop.Name] = $prop.Value }
    } catch {}
  }
  return $ports
}

function Select-FreePort([int]$Start = 19180, [int]$Span = 60) {
  for ($p = $Start; $p -lt ($Start + $Span); $p++) {
    $busy = $false
    try {
      $listener = [System.Net.Sockets.TcpClient]::new()
      $listener.Connect("127.0.0.1", $p)
      $listener.Close()
      $busy = $true
    } catch {}
    if (-not $busy) { return $p }
  }
  return 0
}

function Start-WbGateway([string]$Ws, [string]$PermissionMode, [string]$ModelName = "", [string]$EffortLevel = "") {
  $cached = Get-PortInfo
  $normWs = (Resolve-LongPath $Ws).TrimEnd('\', '/').ToLowerInvariant()
  foreach ($key in $cached.Keys) {
    $entry = $cached[$key]
    if (-not $entry.password) { continue }
    $sameWs = ([string]$entry.cwd).TrimEnd('\', '/').ToLowerInvariant() -eq $normWs
    if (-not $sameWs) { continue }
    $h = Invoke-Gw @("health", "--port", [string]$entry.port, "--password", [string]$entry.password)
    if ($h.code -eq 0 -and $h.obj -and $h.obj.ok) {
      Write-Verbose ("复用同工作区常驻网关 port=" + $entry.port)
      return [pscustomobject]@{ port = [int]$entry.port; password = [string]$entry.password; pid = [int]$entry.pid; reused = $true }
    }
  }
  $port = Select-FreePort
  if ($port -eq 0) { throw "NO_FREE_PORT: 19180-19239 区间无空闲端口。" }
  $startArgs = @("start", "--cwd", $Ws, "--port", [string]$port, "--permission-mode", $PermissionMode, "--timeout-ms", "60000")
  if ($ModelName) { $startArgs += @("--model", $ModelName) }
  if ($EffortLevel) { $startArgs += @("--effort", $EffortLevel) }
  $r = Invoke-Gw $startArgs
  if ($r.code -ne 0 -or -not $r.obj -or -not $r.obj.ok) {
    $msg = if ($r.obj -and $r.obj.error) { $r.obj.error } else { $r.text }
    throw ("GATEWAY_START_FAILED: " + $msg)
  }
  return [pscustomobject]@{ port = [int]$r.obj.port; password = [string]$r.obj.password; pid = [int]$r.obj.pid; reused = [bool]$r.obj.reused }
}

function Stop-WbGateway($Gw) {
  if (-not $Gw) { return }
  if ($Gw.pid -gt 0) {
    Invoke-Gw @("stop", "--pid", [string]$Gw.pid) | Out-Null
  }
}

# ---------------------------------------------------------------- 统一跨进程状态锁（与 server.mjs / .sh 共享 status.json.write.lock）

function Invoke-StatusLock {
  param([scriptblock]$Action)
  $lockPath = "$StatusFile.write.lock"
  $dir = Split-Path -Parent $StatusFile
  if ($dir -and (-not (Test-Path -LiteralPath $dir))) {
    New-Item -ItemType Directory -Path $dir -Force | Out-Null
  }
  $timeoutMs = 3000
  if ($env:WORKBUDDY_STATUS_LOCK_TIMEOUT_MS) {
    $parsed = 0
    if ([int]::TryParse($env:WORKBUDDY_STATUS_LOCK_TIMEOUT_MS, [ref]$parsed) -and $parsed -ge 50) {
      $timeoutMs = $parsed
    }
  }
  $deadline = [DateTime]::UtcNow.AddMilliseconds($timeoutMs)
  $lockStream = $null
  $acquired = $false
  while ([DateTime]::UtcNow -lt $deadline) {
    try {
      $lockStream = [System.IO.File]::Open($lockPath, [System.IO.FileMode]::CreateNew, [System.IO.FileAccess]::Write, [System.IO.FileShare]::None)
      $pidBytes = $utf8NoBom.GetBytes("$PID`n")
      $lockStream.Write($pidBytes, 0, $pidBytes.Length)
      $lockStream.Flush()
      $acquired = $true
      break
    } catch {
      try {
        if (Test-Path -LiteralPath $lockPath) {
          $age = ([DateTime]::UtcNow - (Get-Item -LiteralPath $lockPath).LastWriteTimeUtc).TotalSeconds
          if ($age -gt 15) {
            Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue
            continue
          }
        }
      } catch {}
      Start-Sleep -Milliseconds 25
    }
  }
  if (-not $acquired) { throw "STATUS_LOCK_TIMEOUT: $lockPath" }
  try {
    & $Action
  } finally {
    if ($null -ne $lockStream) {
      try { $lockStream.Close() } catch {}
      try { $lockStream.Dispose() } catch {}
    }
    try { Remove-Item -LiteralPath $lockPath -Force -ErrorAction SilentlyContinue } catch {}
  }
}

function Read-StatusStore {
  $store = [ordered]@{ schema_version = 2; active_key = ""; updated_at = 0; runs = [ordered]@{} }
  if (Test-Path -LiteralPath $StatusFile) {
    try {
      $raw = Get-Content -LiteralPath $StatusFile -Raw -Encoding UTF8 | ConvertFrom-Json
      if ($raw -and $raw.schema_version -eq 2 -and $raw.runs) {
        $runs = [ordered]@{}
        foreach ($prop in $raw.runs.PSObject.Properties) { $runs[$prop.Name] = $prop.Value }
        $store.runs = $runs
        $store.active_key = [string]$raw.active_key
        $store.updated_at = [long]$raw.updated_at
      }
    } catch {}
  }
  return $store
}

function Write-StatusStore($Store) {
  $Store.updated_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
  $json = $Store | ConvertTo-Json -Depth 8
  $tmp = "$StatusFile.tmp.$PID.$([DateTimeOffset]::UtcNow.ToUnixTimeMilliseconds())"
  [System.IO.File]::WriteAllText($tmp, $json, $utf8NoBom)
  Move-Item -LiteralPath $tmp -Destination $StatusFile -Force
}

function Get-TargetRunKey {
  if ($ConvId) { return $ConvId }
  if ($RunId) { return $RunId }
  if ($WorkspaceDir) { return ($WorkspaceDir.TrimEnd('\', '/')) }
  return "__default__"
}

function Set-RunEntry {
  param([hashtable]$Fields)
  Invoke-StatusLock -Action {
    $store = Read-StatusStore
    $key = Get-TargetRunKey
    $entry = $store.runs[$key]
    if (-not $entry) {
      $entry = [pscustomobject]@{ status = "ready"; mode = "locked"; workspace = ""; ws_key = ""; project = ""; project_name = ""; session = ""; session_id = ""; session_title = ""; model = ""; effort = ""; context_window = ""; run_id = $key; conv_id = $key; binding_id = ""; events_file = ""; runner_pid = $null; started_at = 0; updated_at = 0; finished_at = 0; duration_s = 0; exit_code = 0; usage = ""; credit = 0; config_warnings = ""; git_status = ""; git_diff_stat = ""; summary_preview = ""; auth_required = $false }
    }
    foreach ($k in $Fields.Keys) {
      $v = $Fields[$k]
      $entry | Add-Member -NotePropertyName $k -NotePropertyValue $v -Force
    }
    if ($entry.workspace -and (-not $entry.ws_key)) {
      $entry | Add-Member -NotePropertyName "ws_key" -NotePropertyValue ($entry.workspace.TrimEnd('\', '/')) -Force
    }
    if ($entry.project -and (-not $entry.project_name)) {
      $entry | Add-Member -NotePropertyName "project_name" -NotePropertyValue $entry.project -Force
    }
    if ($entry.session -and (-not $entry.session_id)) {
      $entry | Add-Member -NotePropertyName "session_id" -NotePropertyValue $entry.session -Force
    } elseif ($entry.session_id -and (-not $entry.session)) {
      $entry | Add-Member -NotePropertyName "session" -NotePropertyValue $entry.session_id -Force
    }
    $entry.updated_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $store.runs[$key] = $entry
    $store.active_key = $key
    if ($store.runs.Count -gt 64) {
      $keep = [ordered]@{}
      $ordered = $store.runs.GetEnumerator() | Sort-Object -Property @{ Expression = { if ($_.Value.status -eq "running") { 1 } else { 0 } }; Descending = $true }, @{ Expression = { if ($_.Key.StartsWith("conv-") -and $_.Value.status -ne "exited") { 1 } else { 0 } }; Descending = $true }, @{ Expression = { [long]$_.Value.updated_at }; Descending = $true }
      $i = 0
      foreach ($kv in $ordered) {
        if ($i -ge 64) { break }
        $keep[$kv.Key] = $kv.Value
        $i++
      }
      $store.runs = $keep
    }
    Write-StatusStore $store
  }
}

# ---------------------------------------------------------------- 会话数据

function Get-ProjectDirs {
  $roots = @(
    (Join-Path $WbConfigDir "projects"),
    (Join-Path $StateRoot "cbhome\projects")
  )
  $dirs = @()
  foreach ($root in $roots) {
    if (Test-Path -LiteralPath $root) {
      $dirs += @(Get-ChildItem -LiteralPath $root -Directory -ErrorAction SilentlyContinue)
    }
  }
  return $dirs
}

$script:ExcludedSessionIds = $null
function Get-ExcludedSessionIds {
  if ($null -ne $script:ExcludedSessionIds) { return $script:ExcludedSessionIds }
  $set = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  try {
    $r = Invoke-Gw @("excluded-sessions")
    if ($r.code -eq 0 -and $r.obj -and $r.obj.excluded) {
      foreach ($id in $r.obj.excluded) {
        if ($id) { [void]$set.Add([string]$id) }
      }
    }
  } catch {}
  $script:ExcludedSessionIds = $set
  return $set
}

function Get-SessionFiles([string]$Ws, [switch]$IncludeExcluded) {
  $excluded = if ($IncludeExcluded) { $null } else { Get-ExcludedSessionIds }
  $seen = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $all = @()
  foreach ($dir in (Get-ProjectDirs)) {
    $files = @(Get-ChildItem -LiteralPath $dir.FullName -Filter "*.jsonl" -File -ErrorAction SilentlyContinue)
    foreach ($f in $files) {
      $sid = [System.IO.Path]::GetFileNameWithoutExtension($f.Name)
      if ($seen.Contains($sid)) { continue }
      if ($excluded -and $excluded.Contains($sid)) { continue }
      [void]$seen.Add($sid)
      $all += $f
    }
  }
  if (-not $Ws) { return $all }
  $target = (Resolve-LongPath $Ws).TrimEnd('\', '/').ToLowerInvariant()
  $matched = @()
  foreach ($f in $all) {
    $cwd = Get-SessionCwd $f.FullName
    if ($cwd) {
      if ((Resolve-LongPath $cwd).TrimEnd('\', '/').ToLowerInvariant() -eq $target) { $matched += $f }
    } else {
      $slug = $f.Directory.Name.ToLowerInvariant()
      $guess = ($target -replace '[:\\/]', '-').TrimStart('-')
      if ($slug -eq $guess) { $matched += $f }
    }
  }
  return $matched
}

function Get-SessionCwd([string]$Path) {
  try {
    $reader = [System.IO.File]::OpenText($Path)
    $count = 0
    while (-not $reader.EndOfStream -and $count -lt 40) {
      $line = $reader.ReadLine()
      $count++
      if ($line -and $line.Contains('"cwd"')) {
        $obj = $line | ConvertFrom-Json -ErrorAction SilentlyContinue
        if ($obj -and $obj.cwd) { $reader.Close(); return [string]$obj.cwd }
      }
    }
    $reader.Close()
  } catch {}
  return ""
}

function Get-SessionTurns([string]$Path, [int]$Turns) {
  $records = @()
  try {
    $lines = [System.IO.File]::ReadAllLines($Path, $utf8NoBom)
    foreach ($line in $lines) {
      if (-not $line -or -not $line.StartsWith("{")) { continue }
      try { $records += ($line | ConvertFrom-Json) } catch {}
    }
  } catch {}
  $turnsOut = @()
  $title = ""
  foreach ($r in $records) {
    if ($r.type -eq "ai-title" -and $r.aiTitle) { $title = [string]$r.aiTitle }
    if ($r.type -eq "message") {
      $role = [string]$r.role
      if (-not $role -and $r.message) { $role = [string]$r.message.role }
      $text = ""
      $blocks = @()
      if ($r.content) { $blocks = @($r.content) }
      elseif ($r.message -and $r.message.content) { $blocks = @($r.message.content) }
      foreach ($b in $blocks) {
        if ($b -is [string]) { $text += $b; continue }
        if ($b -and $b.text) { $text += [string]$b.text }
      }
      if ($text.Trim()) { $turnsOut += [pscustomobject]@{ role = $role; text = $text.Trim() } }
    }
  }
  $tail = @()
  if ($turnsOut.Count -gt $Turns) { $tail = $turnsOut[($turnsOut.Count - $Turns)..($turnsOut.Count - 1)] } else { $tail = $turnsOut }
  return [pscustomobject]@{ title = $title; turns = $tail; total = $turnsOut.Count }
}

function Format-TurnsMarkdown($Data, [string]$SessionId, [string]$Path) {
  $sb = [System.Text.StringBuilder]::new()
  [void]$sb.AppendLine("# WorkBuddy 会话摘要")
  [void]$sb.AppendLine("")
  [void]$sb.AppendLine("- 会话 ID: " + $SessionId)
  [void]$sb.AppendLine("- 标题: " + $(if ($Data.title) { $Data.title } else { "(未命名)" }))
  [void]$sb.AppendLine("- 文件: " + $Path)
  [void]$sb.AppendLine("- 历史回合总数: " + $Data.total)
  [void]$sb.AppendLine("")
  foreach ($t in $Data.turns) {
    $txt = $t.text
    if ($txt.Length -gt 600) { $txt = $txt.Substring(0, 600) + " ...(截断)" }
    [void]$sb.AppendLine("**" + $t.role + "**: " + $txt)
    [void]$sb.AppendLine("")
  }
  return $sb.ToString()
}

# ---------------------------------------------------------------- Git 摘要

function Get-GitContext([string]$Ws) {
  $result = [pscustomobject]@{ isRepo = $false; statusShort = ""; diffStat = ""; diffHead = ""; branch = "" }
  if (-not $Ws) { return $result }
  $git = Get-Command git -ErrorAction SilentlyContinue
  if (-not $git) { return $result }
  Push-Location -LiteralPath $Ws
  try {
    & git rev-parse --is-inside-work-tree *> $null
    if ($LASTEXITCODE -ne 0) { return $result }
    $result.isRepo = $true
    $result.branch = ((& git rev-parse --abbrev-ref HEAD 2>$null) -join "").Trim()
    $result.statusShort = ((& git status --short 2>$null) | Select-Object -First 80) -join "`n"
    $result.diffStat = ((& git diff --stat 2>$null) | Select-Object -First 60) -join "`n"
    $head = @(& git diff HEAD 2>$null)
    if ($head.Count -gt 200) {
      $result.diffHead = (($head | Select-Object -First 200) -join "`n") + "`n...(diff 超过 200 行已截断)"
    } else {
      $result.diffHead = ($head -join "`n")
    }
  } finally {
    Pop-Location
  }
  return $result
}

# ---------------------------------------------------------------- 通道与鉴权

function Get-AuthState($Gw) {
  if (-not $Gw) { return $null }
  $r = Invoke-Gw @("auth", "--port", [string]$Gw.port, "--password", $Gw.password)
  return $r.obj
}

function Get-LoginUrl($Gw) {
  if (-not $Gw) { return "" }
  $r = Invoke-Gw @("login-url", "--port", [string]$Gw.port, "--password", $Gw.password)
  if ($r.obj -and $r.obj.authUrl) { return [string]$r.obj.authUrl }
  return ""
}

# ---------------------------------------------------------------- 提示词

function Build-TaskPrompt([string]$Ws, [string]$Spec, [string]$Role) {
  $header = @"
<system-reminder data-role="antigravity-workflow">
You are the Principal Software Engineer in a Google Antigravity + WorkBuddy workflow.
Antigravity owns the WHY and the final review; you own the HOW.
Working directory: $Ws

Rules:
- Respect the scope boundaries in the user's task; do not touch unrelated files.
- Match existing codebase conventions (naming, layering, error handling).
- Never dump large files or hundreds of raw log lines into the final answer; summarize.
- Do not run git commit, git push, git reset --hard or git checkout -- unless explicitly requested.
- Leave changes uncommitted for Antigravity's independent review.
- Before finishing, run the relevant build / typecheck / lint / test commands and fix failures.
Deliver a concise report: what changed (file list), why, and the verification commands you ran with their results.
</system-reminder>
"@
  return ($header + "`n`n" + $Spec)
}

function Build-ReviewPrompt([string]$Ws, [string]$Spec, [bool]$IsAdversarial, [string]$BaseRef) {
  if ($IsAdversarial) {
    $role = "You are a Red-Team Adversarial Code and Design Auditor. You are in STRICT READ-ONLY mode inside $Ws - do not modify any file. Do NOT praise the code; actively try to break it. Hunt for flawed assumptions, edge-case crashes, race conditions, state/locking bugs, security boundary gaps and silent failure modes. Report findings grouped by severity (P0/P1/P2/P3) with exact file:line references and minimal reproduction paths."
  } else {
    $role = "You are a Principal Code Reviewer and Architecture Auditor. You are in STRICT READ-ONLY mode inside $Ws - do not modify any file. Report concrete findings grouped by severity (Critical / Warning / Suggestion) with exact file:line references and actionable fixes."
  }
  if ($BaseRef) {
    $role = $role + " Focus on changes relative to base ref '$BaseRef' (inspect git diff $BaseRef...HEAD and any uncommitted changes)."
  }
  return ("<system-reminder data-role=`"antigravity-review`">`n" + $role + "`n</system-reminder>`n`n" + $Spec)
}

# ---------------------------------------------------------------- 子命令

function Invoke-Doctor {
  $lines = @()
  $lines += "== antigravity-workbuddy doctor =="
  $lines += ""

  if ($PSVersionTable.PSVersion.Major -ge 5) { $lines += ("[OK  ] PowerShell " + $PSVersionTable.PSVersion.ToString()) } else { $lines += "[FAIL] PowerShell 需要 5.1 或更高" }
  if ($script:NodeBin) { $lines += ("[OK  ] node " + ((& $script:NodeBin --version) -join "") + "  " + $script:NodeBin) } else { $lines += "[FAIL] 未找到 node（网关通道必需）" }
  if ($script:WbHome) { $lines += ("[OK  ] WorkBuddy 安装目录 " + $script:WbHome) } else { $lines += "[FAIL] 未找到 WorkBuddy 安装目录" }

  if ($script:CliBin) {
    $lines += ("[OK  ] CLI 入口 " + $script:CliBin)
    $cliRoot = Split-Path -Parent (Split-Path -Parent $script:CliBin)
    $lite = Join-Path $cliRoot "dist\codebuddy-lite-wb.mjs"
    if (Test-Path -LiteralPath $lite) { $lines += "[OK  ] bundle: codebuddy-lite-wb.mjs（桌面版只提供该 bundle）" }
    $headless = Join-Path $cliRoot "dist\codebuddy-headless.js"
    if (Test-Path -LiteralPath $headless) { $lines += "[OK  ] bundle: codebuddy-headless.js 存在，CLI -p 通道可用" } else { $lines += "[WARN] 无 headless bundle：-p 通道不可用，本插件固定走 --serve ACP 网关" }
  } else {
    $lines += "[FAIL] 未找到 codebuddy CLI 入口"
  }

  # 真实凭证与网关状态探测（绝不再数 local_storage/*.info 缓存）
  $authInfo = $null
  if ($script:NodeBin) {
    $ar = Invoke-Gw @("auth-status")
    if ($ar.code -eq 0 -and $ar.obj -and $ar.obj.ok) { $authInfo = $ar.obj }
  }
  if ($authInfo) {
    if ($authInfo.liveGatewayCount -gt 0) {
      $lines += ("[OK  ] 常驻网关在线（" + $authInfo.liveGatewayCount + " 个实例）")
    } else {
      $lines += "[OK  ] 网关未常驻（执行时按需启动，冷启动约 10~12s，属正常）"
    }
    if ($authInfo.canPersist) {
      $lines += ("[OK  ] 5.13+ 独立持久化凭证支持已启用（" + $authInfo.authFile + "）")
    } else {
      $lines += "[WARN] 当前 WorkBuddy 版本不支持 CODEBUDDY_AUTH_FILE_PATH，回退内存态凭证（重启后需重登）"
    }
    if ($authInfo.loggedIn) {
      $accTag = if ($authInfo.account) { "（账号: " + $authInfo.account + "）" } else { "" }
      $lines += ("[OK  ] 独立网关已授权" + $accTag)
    } else {
      $lines += "[WARN] 独立网关尚未登录（reason=" + $authInfo.authFileReason + "）—— 请运行 login 或在右侧控制台点击「去登录」"
    }
  } else {
    $lines += "[WARN] 无法检测网关认证状态"
  }

  # 检查 cbhome/projects -> ~/.workbuddy/projects 软链
  if ($script:NodeBin) {
    $jr = Invoke-Gw @("ensure-junction")
    if ($jr.code -eq 0 -and $jr.obj -and $jr.obj.ok) {
      $lines += ("[OK  ] 双端会话同步链接正常（status=" + $jr.obj.status + " -> " + $jr.obj.target + "）")
    } else {
      $lines += ("[WARN] 双端会话同步链接异常: " + $(if ($jr.obj -and $jr.obj.error) { $jr.obj.error } else { $jr.text }))
    }
  }

  if ($Probe) {
    $port = Select-FreePort
    if ($port -gt 0) {
      $r = Invoke-Gw @("start", "--cwd", $env:TEMP, "--port", [string]$port, "--permission-mode", "plan", "--timeout-ms", "45000")
      if ($r.obj -and $r.obj.ok) {
        $lines += ("[OK  ] 网关可启动 port=" + $r.obj.port + " authMode=" + $r.obj.authMode)
        $p2 = Invoke-Gw @("probe", "--port", [string]$port, "--password", [string]$r.obj.password, "--timeout-ms", "60000")
        if ($p2.code -eq 0) { $lines += "[OK  ] 模型调用可用（真实探测通过）" }
        elseif ($p2.code -eq 4) { $lines += "[WARN] 模型调用被拒：需要先登录" }
        else { $lines += ("[WARN] 探测失败: " + $p2.text) }
        if ($r.obj.pid -gt 0) { Invoke-Gw @("stop", "--pid", [string]$r.obj.pid) | Out-Null }
      } else {
        $lines += ("[FAIL] 网关启动失败: " + $r.text)
      }
    }
  }

  $git = Get-Command git -ErrorAction SilentlyContinue
  if ($git) { $lines += ("[OK  ] git " + ((& git --version) -join "")) } else { $lines += "[WARN] 未找到 git：worktree 隔离与 diff 摘要不可用" }

  try {
    $probe = Join-Path $StateRoot ".write-probe"
    [System.IO.File]::WriteAllText($probe, "ok", $utf8NoBom)
    $readBack = [System.IO.File]::ReadAllText($probe)
    [System.IO.File]::Delete($probe)
    if ($readBack -eq "ok") { $lines += ("[OK  ] 状态目录可写 " + $StateRoot) } else { $lines += ("[FAIL] 状态目录写入校验失败: " + $StateRoot) }
  } catch {
    $lines += ("[FAIL] 状态目录不可写: " + $StateRoot)
  }

  $sidecar = Join-Path (Split-Path -Parent (Split-Path -Parent $SkillDir)) "sidecars\workbuddy-console\server.mjs"
  if (Test-Path -LiteralPath $sidecar) { $lines += "[OK  ] 右侧控制台文件完整" } else { $lines += "[WARN] 控制台文件缺失" }

  $lines += ""
  $okCount = @($lines | Where-Object { $_ -like "[[]OK*" }).Count
  $warnCount = @($lines | Where-Object { $_ -like "[[]WARN*" }).Count
  $failCount = @($lines | Where-Object { $_ -like "[[]FAIL*" }).Count
  $lines += ("结果: " + $okCount + " 项正常, " + $warnCount + " 项警告, " + $failCount + " 项失败")
  if ($authInfo -and $authInfo.loggedIn) {
    $lines += "登录: 独立持久化凭证已就绪（重启不掉登录）。"
  } else {
    $lines += "登录（首次必需）: 在右侧控制台点「去登录」或在 Antigravity 里说「/workbuddy 登录」获取一次性授权链接（5.13+ 一次登录永久保留）。"
  }
  $lines -join "`n" | Write-Output
  if ($failCount -gt 0) { exit 5 }
  exit 0
}

function Invoke-Login {
  $boundStore = Read-StatusStore
  $boundKey = if ($ConvId) { $ConvId } elseif ($boundStore.active_key) { [string]$boundStore.active_key } else { "" }
  $boundEntry = if ($boundKey) { $boundStore.runs[$boundKey] } else { $null }

  $ws = $WorkspaceDir
  if ((-not $ws -or -not (Test-Path -LiteralPath $ws)) -and $boundEntry -and $boundEntry.workspace) {
    $ws = [string]$boundEntry.workspace
  }
  if (-not $ws -or -not (Test-Path -LiteralPath $ws)) { $ws = $HOME }

  $effectiveModel = $Model
  $effectiveEffort = $Effort
  if (-not $effectiveModel -and $boundEntry -and $boundEntry.model -and ([string]$boundEntry.model -ne "antigravity-only")) {
    $effectiveModel = [string]$boundEntry.model
  }
  if (-not $effectiveEffort -and $boundEntry -and $boundEntry.effort) {
    $effectiveEffort = [string]$boundEntry.effort
  }

  $gw = $null
  $authorized = $false
  try {
    $gw = Start-WbGateway $ws "acceptEdits" $effectiveModel $effectiveEffort
    Write-Output ("==> 网关就绪 port=" + $gw.port + " pid=" + $gw.pid + $(if ($effectiveModel) { " model=" + $effectiveModel } else { "" }) + $(if ($effectiveEffort) { " effort=" + $effectiveEffort } else { "" }) + " cwd=" + $ws)

    $probeArgs = @("probe", "--port", [string]$gw.port, "--password", $gw.password, "--timeout-ms", "60000")
    $p0 = Invoke-Gw $probeArgs
    if ($p0.code -eq 0) {
      Write-Output "==> 模型调用已可用，无需重新登录。"
      $authorized = $true
      exit 0
    }

    $url = Get-LoginUrl $gw
    if (-not $url) { [Console]::Error.WriteLine("ERROR: 网关未返回登录链接"); exit 1 }
    Write-Output ""
    Write-Output "请在浏览器打开以下链接完成登录（一次性链接，完成后凭证将隔离持久化）："
    Write-Output $url
    Write-Output ""
    Write-Output ("正在等待授权（最多 " + $LoginWaitSeconds + " 秒，每 8 秒探测一次）...")

    $deadline = (Get-Date).AddSeconds($LoginWaitSeconds)
    while ((Get-Date) -lt $deadline) {
      Start-Sleep -Seconds 8
      $p = Invoke-Gw $probeArgs
      if ($p.code -eq 0) {
        Write-Output "==> 授权成功，凭证已持久化，模型调用已可用。"
        $authorized = $true
        exit 0
      }
    }
    Write-Output "==> 仍在等待授权。网关保持运行以便回调落盘；完成浏览器登录后运行 doctor 复查。"
    Write-Output ("==> 网关 pid=" + $gw.pid + " port=" + $gw.port)
    exit 0
  } finally {
    if ($authorized -and $gw -and $EphemeralGateway) { Stop-WbGateway $gw }
  }
}

function Get-LiveCapabilities {
  if ($script:NodeBin) {
    try {
      $r = Invoke-Gw @("capabilities")
      if ($r.code -eq 0 -and $r.obj -and $r.obj.ok) { return $r.obj }
    } catch {}
  }
  $models = @()
  $fallback = Join-Path $SkillDir "resources\models.json"
  if (Test-Path -LiteralPath $fallback) {
    try {
      $j = Get-Content -LiteralPath $fallback -Raw -Encoding UTF8 | ConvertFrom-Json
      foreach ($m in $j.models) { if ($m) { $models += [pscustomobject]@{ slug = [string]$m; name = [string]$m } } }
    } catch {}
  }
  return [pscustomobject]@{
    models = $models
    efforts = @("disabled", "minimal", "low", "medium", "high", "xhigh", "max", "enabled")
    contextWindows = @(200000, 300000, 1000000)
    projects = @()
  }
}

function Invoke-ListOptions {
  $cap = Get-LiveCapabilities
  $modelSlugs = @($cap.models | ForEach-Object { if ($_.slug) { $_.slug } else { [string]$_ } })
  $efforts = @($cap.efforts)
  $sb = [System.Text.StringBuilder]::new()
  [void]$sb.AppendLine('- 通道: gateway（codebuddy --serve + ACP）')
  if ($modelSlugs.Count -gt 0) {
    [void]$sb.AppendLine("- models（实时合并目录，可手填任意 ID）: " + ($modelSlugs -join ", "))
  } else {
    [void]$sb.AppendLine("- models: (未获取到，可手填模型 ID)")
  }
  [void]$sb.AppendLine("- efforts: " + ($efforts -join ", "))
  [void]$sb.AppendLine("- context_windows: " + (($cap.contextWindows) -join ", "))
  if ($cap.projects -and $cap.projects.Count -gt 0) {
    [void]$sb.AppendLine("- projects:")
    foreach ($p in $cap.projects) {
      [void]$sb.AppendLine("  - " + $p.name + " | " + $p.path)
    }
  }
  [void]$sb.AppendLine("- 会话: " + ((Get-SessionFiles "").Count) + " 个本地会话文件")
  $sb.ToString() | Write-Output
  exit 0
}

function Invoke-ListOptionsSnapshot([bool]$IncludeSessions = $false) {
  $cap = Get-LiveCapabilities
  $modelSlugs = @($cap.models | ForEach-Object { if ($_.slug) { $_.slug } else { [string]$_ } })
  $sb = [System.Text.StringBuilder]::new()
  [void]$sb.AppendLine("- 通道: gateway（codebuddy --serve + ACP）")
  if ($modelSlugs.Count -gt 0) { [void]$sb.AppendLine("- models: " + ($modelSlugs -join ", ")) } else { [void]$sb.AppendLine("- models: (未知)") }
  [void]$sb.AppendLine("- efforts: " + (($cap.efforts) -join ", "))
  [void]$sb.AppendLine("- context_windows: " + (($cap.contextWindows) -join ", "))
  if ($cap.projects -and $cap.projects.Count -gt 0) {
    [void]$sb.AppendLine("- projects:")
    foreach ($p in $cap.projects) {
      [void]$sb.AppendLine("  - " + $p.name + " | " + $p.path)
    }
    if ($IncludeSessions) {
      [void]$sb.AppendLine("- project_sessions:")
      foreach ($p in ($cap.projects | Select-Object -First 8)) {
        if (-not $p.sessions -or $p.sessions.Count -eq 0) { continue }
        [void]$sb.AppendLine("  - " + $p.name + ":")
        foreach ($s in ($p.sessions | Select-Object -First 6)) {
          [void]$sb.AppendLine("    - " + $s.id + " | " + $s.title)
        }
      }
    }
  }
  return $sb.ToString().TrimEnd()
}

function Invoke-SyncOptions {
  $pluginDir = Split-Path -Parent (Split-Path -Parent $SkillDir)
  $pairs = @(
    @{ path = (Join-Path $SkillDir "SKILL.md"); includeSessions = $true },
    @{ path = (Join-Path $pluginDir "rules\AGENTS.md"); includeSessions = $false }
  )
  foreach ($pair in $pairs) {
    $t = $pair.path
    if (-not (Test-Path -LiteralPath $t)) { continue }
    $snapshot = Invoke-ListOptionsSnapshot $pair.includeSessions
    $block = $OptionsStart + "`n" + $snapshot + "`n" + $OptionsEnd
    $content = [System.IO.File]::ReadAllText($t, $utf8NoBom)
    $pattern = [regex]::Escape($OptionsStart) + "[\s\S]*?" + [regex]::Escape($OptionsEnd)
    if ($content -match $pattern) {
      $content = [regex]::Replace($content, $pattern, [System.Text.RegularExpressions.MatchEvaluator] { param($m) $block })
    } else {
      $content = $content + "`n`n" + $block + "`n"
    }
    [System.IO.File]::WriteAllText($t, $content, $utf8NoBom)
  }
  Write-Output "已同步本机模型与项目快照到 SKILL.md 与 rules/AGENTS.md"
  exit 0
}

function Invoke-ListProjects {
  $excluded = Get-ExcludedSessionIds
  $seenSids = [System.Collections.Generic.HashSet[string]]::new([System.StringComparer]::OrdinalIgnoreCase)
  $byWs = @{}
  foreach ($dir in (Get-ProjectDirs)) {
    $files = @(Get-ChildItem -LiteralPath $dir.FullName -Filter "*.jsonl" -File -ErrorAction SilentlyContinue | Sort-Object LastWriteTime -Descending)
    foreach ($f in $files) {
      $sid = [System.IO.Path]::GetFileNameWithoutExtension($f.Name)
      if ($seenSids.Contains($sid) -or $excluded.Contains($sid)) { continue }
      [void]$seenSids.Add($sid)
      $cwd = Get-SessionCwd $f.FullName
      $key = if ($cwd) { (Resolve-LongPath $cwd).TrimEnd('\', '/').ToLowerInvariant() } else { $dir.Name.ToLowerInvariant() }
      if (-not $byWs.ContainsKey($key)) {
        $name = if ($cwd) { Split-Path -Leaf ($cwd.TrimEnd('\', '/')) } else { $dir.Name }
        $byWs[$key] = [pscustomobject]@{ project = $name; workspace = $cwd; sessions = 0; updatedDt = $f.LastWriteTime }
      }
      $byWs[$key].sessions++
      if ($f.LastWriteTime -gt $byWs[$key].updatedDt) { $byWs[$key].updatedDt = $f.LastWriteTime }
    }
  }
  $rows = @($byWs.Values | Sort-Object -Property updatedDt -Descending | ForEach-Object {
    [pscustomobject]@{ project = $_.project; workspace = $_.workspace; sessions = $_.sessions; updated = $_.updatedDt.ToString("yyyy-MM-dd HH:mm") }
  })
  if ($rows.Count -eq 0) { Write-Output "（未发现 WorkBuddy 项目）"; exit 0 }
  $sb = [System.Text.StringBuilder]::new()
  [void]$sb.AppendLine("| 项目 | 工作区 | 会话数 | 最近更新 |")
  [void]$sb.AppendLine("| --- | --- | --- | --- |")
  foreach ($r in $rows) { [void]$sb.AppendLine("| " + $r.project + " | " + $r.workspace + " | " + $r.sessions + " | " + $r.updated + " |") }
  $sb.ToString() | Write-Output
  exit 0
}

function Test-IsUnassignedCwd([string]$Cwd) {
  if (-not $Cwd) { return $true }
  $norm = (Resolve-LongPath $Cwd).TrimEnd('\', '/')
  if (-not $norm -or $norm -match '^[A-Za-z]:$') { return $true }
  $homeNorm = (Resolve-LongPath $HOME).TrimEnd('\', '/')
  if ($norm.Equals($homeNorm, [System.StringComparison]::OrdinalIgnoreCase)) { return $true }
  if ($norm -match '[\\/]\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$') { return $true }
  return $false
}

function Invoke-ListSessions {
  $queryWs = if ($All -or $Unassigned) { "" } else { $WorkspaceDir }
  $files = @(Get-SessionFiles $queryWs | Sort-Object LastWriteTime -Descending)
  if ($Unassigned) {
    $files = @($files | Where-Object { Test-IsUnassignedCwd (Get-SessionCwd $_.FullName) })
  }
  $total = $files.Count
  if ($total -eq 0) {
    if ($Unassigned) { Write-Output "（没有项目外/临时任务会话）" }
    elseif ($All) { Write-Output "（没有 WorkBuddy 会话）" }
    else { Write-Output "（该工作区没有 WorkBuddy 会话）" }
    exit 0
  }
  $startIdx = [Math]::Max(0, $Offset)
  if ($startIdx -ge $total) {
    Write-Output ("（共 " + $total + " 条会话，Offset=" + $startIdx + " 已超出范围）")
    exit 0
  }
  $slice = @($files | Select-Object -Skip $startIdx -First $Limit)
  $showWs = ($All -or $Unassigned)
  $sb = [System.Text.StringBuilder]::new()
  if ($showWs) {
    [void]$sb.AppendLine("| 会话 ID | 标题 | 工作区 | 回合 | 最近更新 |")
    [void]$sb.AppendLine("| --- | --- | --- | --- | --- |")
  } else {
    [void]$sb.AppendLine("| 会话 ID | 标题 | 回合 | 最近更新 |")
    [void]$sb.AppendLine("| --- | --- | --- | --- |")
  }
  foreach ($f in $slice) {
    $d = Get-SessionTurns $f.FullName 2
    $sid = [System.IO.Path]::GetFileNameWithoutExtension($f.Name)
    $ttl = if ($d.title) { $d.title } else { "（未命名）" }
    if ($showWs) {
      $cwdVal = Get-SessionCwd $f.FullName
      $wsDisp = if ($cwdVal) { $cwdVal } else { "(未绑定)" }
      [void]$sb.AppendLine("| " + $sid + " | " + $ttl + " | " + $wsDisp + " | " + $d.total + " | " + $f.LastWriteTime.ToString("yyyy-MM-dd HH:mm") + " |")
    } else {
      [void]$sb.AppendLine("| " + $sid + " | " + $ttl + " | " + $d.total + " | " + $f.LastWriteTime.ToString("yyyy-MM-dd HH:mm") + " |")
    }
  }
  if ($total -gt ($startIdx + $slice.Count)) {
    [void]$sb.AppendLine("")
    [void]$sb.AppendLine("（共 " + $total + " 条，当前显示第 " + ($startIdx + 1) + "-" + ($startIdx + $slice.Count) + " 条；可用 -Offset " + ($startIdx + $slice.Count) + " 查看更多）")
  }
  $sb.ToString() | Write-Output
  exit 0
}

function Find-SessionFile([string]$Sid, [string]$Ws) {
  $files = @(Get-SessionFiles $Ws)
  foreach ($f in $files) {
    if ([System.IO.Path]::GetFileNameWithoutExtension($f.Name) -eq $Sid) { return $f }
  }
  if ($Ws) {
    foreach ($f in @(Get-SessionFiles "")) {
      if ([System.IO.Path]::GetFileNameWithoutExtension($f.Name) -eq $Sid) { return $f }
    }
  }
  return $null
}

function Invoke-ShowSession([string]$Sid) {
  if (-not $Sid) { [Console]::Error.WriteLine("ERROR: show-session 需要会话 ID"); exit 2 }
  $f = Find-SessionFile $Sid $WorkspaceDir
  if (-not $f) { [Console]::Error.WriteLine("ERROR: 未找到会话文件 " + $Sid); exit 3 }
  $data = Get-SessionTurns $f.FullName $Turns
  $md = Format-TurnsMarkdown $data $Sid $f.FullName
  if ($RunId -or $ConvId) {
    $fields = @{
      status = "ready"
      mode = "resume"
      workspace = $WorkspaceDir
      ws_key = ($WorkspaceDir.TrimEnd('\', '/'))
      session = $Sid
      session_id = $Sid
      session_title = $data.title
      imported_turns = $data.total
      summary_preview = $md.Substring(0, [Math]::Min(600, $md.Length))
    }
    if ($Project) { $fields["project"] = $Project; $fields["project_name"] = $Project }
    if ($Model) { $fields["model"] = $Model }
    if ($Effort -and $Model -ne "antigravity-only") { $fields["effort"] = $Effort }
    if ($ContextWindow -and ($ContextWindow -match '^\d+$') -and $Model -ne "antigravity-only") { $fields["context_window"] = [int]$ContextWindow }
    Set-RunEntry $fields
  }
  $md | Write-Output
  exit 0
}

function Invoke-SetStatus([string]$State) {
  $key = Get-TargetRunKey
  if ($State -eq "exited") {
    $store = Read-StatusStore
    $cur = $store.runs[$key]
    if ($cur -and $cur.status -eq "running") {
      [Console]::Error.WriteLine("ERROR: 任务仍在运行，请先停止再退出 /workbuddy")
      exit 1
    }
  }
  $fields = @{ status = $State }
  if ($WorkspaceDir) {
    $wsNorm = (Resolve-LongPath $WorkspaceDir).TrimEnd('\', '/')
    $fields["workspace"] = $wsNorm
    $fields["ws_key"] = $wsNorm
  }
  if ($script:ScriptBound.ContainsKey("Project")) { $fields["project"] = $Project; $fields["project_name"] = $Project }
  if ($script:ScriptBound.ContainsKey("Session")) { $fields["session"] = $Session; $fields["session_id"] = $Session }
  if ($script:ScriptBound.ContainsKey("SessionTitle")) { $fields["session_title"] = $SessionTitle }
  if ($script:ScriptBound.ContainsKey("Model")) {
    $fields["model"] = $Model
    if ($Model -eq "antigravity-only") { $fields["effort"] = ""; $fields["context_window"] = "" }
  }
  if ($script:ScriptBound.ContainsKey("Effort") -and $Model -ne "antigravity-only") { $fields["effort"] = $Effort }
  if ($script:ScriptBound.ContainsKey("ContextWindow") -and $Model -ne "antigravity-only") {
    $fields["context_window"] = if ($ContextWindow -match '^\d+$') { [int]$ContextWindow } else { "" }
  }
  if ($State -eq "exited") { $fields["finished_at"] = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() }
  Set-RunEntry $fields
  Write-Output ("状态已更新: " + $State + " | key=" + $key)
  exit 0
}

function Invoke-Cleanup {
  $r = Invoke-Gw @("cleanup")
  if ($r.code -eq 0 -and $r.obj) {
    Write-Output ("已清理运行态垃圾：临时文件 " + $r.obj.removedFiles + " 个，失效网关记录 " + $r.obj.prunedGateways + " 条")
    exit 0
  }
  [Console]::Error.WriteLine("ERROR: cleanup 失败: " + $r.text)
  exit 1
}

function Invoke-AgentTask([string]$Kind) {
  if (-not $WorkspaceDir -or -not (Test-Path -LiteralPath $WorkspaceDir)) {
    [Console]::Error.WriteLine("ERROR: 工作区不存在: " + $WorkspaceDir); exit 2
  }
  $ws = Resolve-LongPath $WorkspaceDir

  # 提前 fail-closed 校验所有 -Image 附件
  $resolvedImages = @()
  foreach ($img in $Image) {
    if ([string]::IsNullOrWhiteSpace($img)) { continue }
    if (-not (Test-Path -LiteralPath $img -PathType Leaf)) {
      [Console]::Error.WriteLine("ERROR: 图片文件不存在: " + $img); exit 2
    }
    $resolvedImages += (Resolve-LongPath $img)
  }

  $spec = $Prompt
  if ($InputFile) {
    if (-not (Test-Path -LiteralPath $InputFile)) { [Console]::Error.WriteLine("ERROR: 规格文件不存在: " + $InputFile); exit 2 }
    $spec = [System.IO.File]::ReadAllText($InputFile, $utf8NoBom)
  }
  if (-not $spec) { [Console]::Error.WriteLine("ERROR: 需要 -Prompt 或输入文件"); exit 2 }

  $sessionFile = if ($OutputFile) { "$OutputFile.session_id" } else { "" }

  $useWorktree = $false
  if ($Worktree) {
    $gitCtx = Get-GitContext $ws
    if (-not $gitCtx.isRepo) { [Console]::Error.WriteLine("ERROR: -Worktree 需要 Git 仓库，拒绝降级到主工作区。"); exit 2 }
    $wtRoot = Join-Path $StateRoot "worktrees"
    if (-not (Test-Path -LiteralPath $wtRoot)) { New-Item -ItemType Directory -Path $wtRoot -Force | Out-Null }
    $wtName = "wb-" + (Get-Date -Format "MMddHHmmss")
    $wtPath = Join-Path $wtRoot $wtName
    Push-Location -LiteralPath $ws
    try {
      & git worktree add $wtPath -b $wtName *> $null
      if ($LASTEXITCODE -ne 0) { & git worktree add $wtPath *> $null }
      if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("ERROR: git worktree add 失败"); exit 2 }
    } finally { Pop-Location }
    $ws = $wtPath
    $useWorktree = $true
    Write-Output ("==> [WorkBuddy] 已创建隔离 worktree: " + $wtPath)
  }

  $key = Get-TargetRunKey
  $boundStore = Read-StatusStore
  $boundEntry = $boundStore.runs[$key]
  $effectiveModel = $Model
  $effectiveEffort = $Effort
  $effectiveContextWindow = $ContextWindow
  if (-not $effectiveModel -and $boundEntry -and $boundEntry.model) { $effectiveModel = [string]$boundEntry.model }
  if (-not $effectiveEffort -and $boundEntry -and $boundEntry.effort) { $effectiveEffort = [string]$boundEntry.effort }
  if (-not $effectiveContextWindow -and $boundEntry -and $boundEntry.context_window) { $effectiveContextWindow = [string]$boundEntry.context_window }
  if ($effectiveModel -eq "antigravity-only") {
    [Console]::Error.WriteLine("ERROR: 当前对话已锁定为「仅用 Antigravity (antigravity-only)」，禁止调用 WorkBuddy 网关。请由 Antigravity 直接完成，或重新运行 /workbuddy 切换回 WorkBuddy 模型。")
    exit 5
  }

  $acpMode = if ($Kind -eq "review" -or $ReadOnly.IsPresent) { "plan" } else { "acceptEdits" }
  $perm = "acceptEdits"
  $oldBoundSid = if ($boundEntry -and $boundEntry.session_id) { [string]$boundEntry.session_id } else { "" }
  $effectiveSession = $Session
  if ($Kind -eq "execute" -and $sessionFile -and (Test-Path -LiteralPath $sessionFile)) {
    Remove-Item -LiteralPath $sessionFile -Force -ErrorAction SilentlyContinue
  }
  if (-not $effectiveSession -and ($Kind -eq "resume" -or $Kind -eq "fork") -and $Last) {
    $candFiles = @(Get-SessionFiles $(if ($All) { "" } else { $ws }) | Sort-Object LastWriteTime -Descending)
    if ($candFiles.Count -eq 0 -and (-not $All)) {
      $candFiles = @(Get-SessionFiles "" | Sort-Object LastWriteTime -Descending)
    }
    if ($candFiles.Count -eq 0) {
      [Console]::Error.WriteLine("ERROR: -Last 未找到可续聊的本地会话。")
      exit 2
    }
    $effectiveSession = [System.IO.Path]::GetFileNameWithoutExtension($candFiles[0].Name)
    Write-Output ("==> [WorkBuddy] -Last 自动匹配最近会话: " + $effectiveSession)
  }
  if (-not $effectiveSession -and ($Kind -eq "resume" -or $Kind -eq "fork") -and $sessionFile -and (Test-Path -LiteralPath $sessionFile)) {
    $sidFromFile = ((Get-Content -LiteralPath $sessionFile -TotalCount 1 -Encoding UTF8 -ErrorAction SilentlyContinue) -join "").Trim()
    if ($sidFromFile) {
      $effectiveSession = $sidFromFile
      Write-Output ("==> [WorkBuddy] 从伴生会话文件读取目标会话: " + $effectiveSession)
    }
  }
  if (-not $effectiveSession -and ($Kind -eq "resume" -or $Kind -eq "fork") -and $boundEntry -and $boundEntry.session_id) {
    $effectiveSession = [string]$boundEntry.session_id
  }

  $useStructured = ($Structured.IsPresent -or (-not [string]::IsNullOrWhiteSpace($Schema)))
  $schemaPath = ""
  $schemaText = ""
  $schemaRequired = @()
  if ($useStructured) {
    $schemaPath = if ($Schema) { $Schema } else { Join-Path $SkillDir "resources\report.schema.json" }
    if (-not (Test-Path -LiteralPath $schemaPath -PathType Leaf)) {
      [Console]::Error.WriteLine("ERROR: 结构化 Schema 文件不存在: " + $schemaPath)
      exit 2
    }
    $schemaText = [System.IO.File]::ReadAllText($schemaPath, $utf8NoBom)
    try {
      $schemaObj = $schemaText | ConvertFrom-Json
      if ($schemaObj -and $schemaObj.required) {
        $schemaRequired = @($schemaObj.required | ForEach-Object { [string]$_ })
      }
    } catch {
      [Console]::Error.WriteLine("ERROR: Schema JSON 无法解析: " + $schemaPath)
      exit 2
    }
  }

  $gw = $null
  $startedHere = $false
  $taskExitCode = 0
  $authRequiredAbort = $false
  try {
    $gw = Start-WbGateway $ws $perm $effectiveModel $effectiveEffort
    $startedHere = -not $gw.reused
    Write-Output ("==> [WorkBuddy] 网关就绪 port=" + $gw.port + " reused=" + $gw.reused + " mode=" + $acpMode + $(if ($effectiveModel) { " model=" + $effectiveModel } else { "" }) + $(if ($effectiveEffort) { " effort=" + $effectiveEffort } else { "" }) + $(if ($effectiveContextWindow) { " ctx=" + $effectiveContextWindow } else { "" }) + $(if ($resolvedImages.Count -gt 0) { " images=" + $resolvedImages.Count } else { "" }))

    if ($Kind -eq "review") {
      Write-Output ("==> [WorkBuddy] 只读审查（ACP mode=plan + 只读约束提示词，工作区 " + $ws + "）")
    } else {
      Write-Output ("==> [WorkBuddy] 开始实现与自测（工作区 " + $ws + "）")
    }

    $acpResumeSession = ""
    $forkSourceSessionId = ""
    if ($effectiveSession) {
      $sf = Find-SessionFile $effectiveSession $ws
      if ($Kind -eq "fork") {
        $forkSourceSessionId = $effectiveSession
        if ($sf) {
          $hist = Get-SessionTurns $sf.FullName 10
          $histMd = Format-TurnsMarkdown $hist $effectiveSession $sf.FullName
          $spec = "<system-reminder data-role=`"fork-history`">`n以下是该会话的历史上下文（用于分支接续，不是当前任务）：`n" + $histMd + "`n</system-reminder>`n`n" + $spec
          Write-Output ("==> [WorkBuddy] 分支新会话：已导入历史 " + $effectiveSession + "（" + $hist.total + " 回合）")
        } else {
          Write-Output ("==> [WorkBuddy] 警告：未找到分支源会话文件 " + $effectiveSession + "，将按全新会话执行。")
        }
      } elseif ($sf) {
        $acpResumeSession = $effectiveSession
        $hist = Get-SessionTurns $sf.FullName 2
        Write-Output ("==> [WorkBuddy] ACP 原位续聊目标会话 " + $effectiveSession + "（已有 " + $hist.total + " 回合，将直接追加到同一 .jsonl）")
        Set-RunEntry @{ session = $effectiveSession; session_id = $effectiveSession; session_title = $(if ($SessionTitle) { $SessionTitle } elseif ($hist.title) { $hist.title } else { "" }) }
      } else {
        Write-Output ("==> [WorkBuddy] 警告：本地未找到会话文件 " + $effectiveSession + "，将由 ACP 尝试新建会话。")
      }
    }

    $isShortDirectPrompt = (-not $InputFile) -and (-not $useWorktree) -and (-not $useStructured) -and ($spec.Length -le 48) -and ($spec -notmatch "[\r\n]")
    $fullPrompt = if ($Kind -eq "review") {
      Build-ReviewPrompt $ws $spec $Adversarial.IsPresent $Base
    } elseif ($Kind -eq "resume" -and $acpResumeSession) {
      $spec
    } elseif ($Kind -eq "execute" -and $isShortDirectPrompt) {
      $spec
    } else {
      Build-TaskPrompt $ws $spec "engineer"
    }

    if ($useWorktree) {
      $fullPrompt = "<system-reminder data-role=`"antigravity-worktree`">`nYou are working inside a dedicated git worktree at $ws. Do not switch branches.`n</system-reminder>`n`n" + $fullPrompt
    }
    if ($useStructured) {
      $fullPrompt = "<system-reminder data-role=`"antigravity-schema`">`nYou MUST output ONLY a single valid JSON object conforming strictly to the JSON Schema below (no extra commentary outside JSON):`n" + $schemaText + "`n</system-reminder>`n`n" + $fullPrompt
    }

    $runDir = if ($OutputFile) { Split-Path -Parent $OutputFile } else { $StateRoot }
    if (-not (Test-Path -LiteralPath $runDir)) { New-Item -ItemType Directory -Path $runDir -Force | Out-Null }
    $stamp = Get-Date -Format "yyyyMMdd-HHmmss"
    $promptFile = Join-Path $runDir ("wb-prompt-" + $stamp + ".txt")
    $eventsFile = Join-Path $runDir ("wb-events-" + $stamp + ".jsonl")
    $logFile = Join-Path $runDir ("wb-run-" + $stamp + ".log")
    [System.IO.File]::WriteAllText($promptFile, $fullPrompt, $utf8NoBom)

    $startedAt = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
    $ctxInt = if ($effectiveContextWindow -match '^\d+$') { [int]$effectiveContextWindow } else { "" }
    $runningFields = @{
      status = "running"
      mode = $Kind
      workspace = $ws
      ws_key = $ws
      started_at = $startedAt
      run_id = $stamp
      conv_id = $key
      runner_pid = $PID
      events_file = $eventsFile
      model = $effectiveModel
      effort = $effectiveEffort
      context_window = $ctxInt
      config_warnings = ""
      auth_required = $false
    }
    if ($Kind -eq "execute" -and (-not $effectiveSession)) {
      # 新建会话开始执行时立刻清空旧会话 ID 与旧标题，绝不把上个会话名串写到新会话！
      $runningFields["session"] = ""
      $runningFields["session_id"] = ""
      $runningFields["session_title"] = if ($SessionTitle) { $SessionTitle } else { "" }
    }
    Set-RunEntry $runningFields

    $hbMs = if ($env:WORKBUDDY_HEARTBEAT_MS -and ($env:WORKBUDDY_HEARTBEAT_MS -match '^\d+$')) { $env:WORKBUDDY_HEARTBEAT_MS } else { "25000" }
    $gwArgs = @(
      "run",
      "--port", [string]$gw.port,
      "--password", $gw.password,
      "--cwd", $ws,
      "--mode", $acpMode,
      "--text-file", $promptFile,
      "--events", $eventsFile,
      "--out", (Join-Path $runDir ("wb-last-" + $stamp + ".md")),
      "--timeout-ms", [string]($TimeoutSeconds * 1000),
      "--heartbeat-ms", $hbMs
    )
    if ($acpResumeSession) { $gwArgs += @("--session", $acpResumeSession) }
    if ($effectiveModel) { $gwArgs += @("--model", $effectiveModel) }
    if ($effectiveEffort) { $gwArgs += @("--effort", $effectiveEffort) }
    if ($effectiveContextWindow -and ($effectiveContextWindow -match '^\d+$')) { $gwArgs += @("--context-window", $effectiveContextWindow) }
    if ($NoQueueOnLock) { $gwArgs += "--no-queue-on-lock" }
    foreach ($imgPath in $resolvedImages) { $gwArgs += @("--image", $imgPath) }

    $r = Invoke-Gw $gwArgs -StreamProgress
    $durationS = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds() - $startedAt

    if ($r.obj -and $r.obj.authRequired) {
      $loginUrl = Get-LoginUrl $gw
      Set-RunEntry @{ status = "error"; runner_pid = $null; finished_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds(); duration_s = $durationS; exit_code = 4; auth_required = $true; summary_preview = "AUTH_REQUIRED" }
      Write-Output "==> [WorkBuddy] HINT: 模型调用被拒（未登录）"
      Write-Output ("==> [WorkBuddy] 请先登录: " + $loginUrl)
      $authRequiredAbort = $true
      $taskExitCode = 4
    } elseif (($r.code -eq 7) -or ($r.obj -and $r.obj.code -eq "WRITER_OCCUPIED")) {
      Set-RunEntry @{ status = "error"; runner_pid = $null; finished_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds(); duration_s = $durationS; exit_code = 7; auth_required = $false; summary_preview = "WRITER_OCCUPIED" }
      Write-Output "==> [WorkBuddy] HINT_WRITER_OCCUPIED: WorkBuddy 桌面端正占用该会话写锁（自动队列投递未受理），请切换桌面端会话后重试，或改用 fork 分支新建。"
      $taskExitCode = 7
    } else {
      $cfgWarnStr = ""
      if ($r.obj -and $r.obj.configWarnings -and $r.obj.configWarnings.Count -gt 0) {
        $cfgWarnStr = ($r.obj.configWarnings -join "; ")
        Write-Output ("==> [WorkBuddy] 配置提示: " + $cfgWarnStr)
      }

      $finalText = ""
      if ($r.obj -and $r.obj.out -and (Test-Path -LiteralPath $r.obj.out)) {
        $finalText = [System.IO.File]::ReadAllText($r.obj.out, $utf8NoBom)
      }
      [System.IO.File]::WriteAllText($logFile, ($r.text + "`n`n--- final ---`n" + $finalText), $utf8NoBom)

      $gitCtx = Get-GitContext $ws
      $sb = [System.Text.StringBuilder]::new()
      [void]$sb.AppendLine($finalText.TrimEnd())
      [void]$sb.AppendLine("")
      [void]$sb.AppendLine("---")
      [void]$sb.AppendLine("## 执行摘要")
      [void]$sb.AppendLine("")
      [void]$sb.AppendLine("- runId: " + $(if ($r.obj) { $r.obj.runId } else { "unknown" }))
      [void]$sb.AppendLine("- 耗时: " + $durationS + " 秒")
      [void]$sb.AppendLine("- 工具调用: " + $(if ($r.obj) { $r.obj.toolCalls } else { 0 }))
      [void]$sb.AppendLine("- 会话: " + $(if ($r.obj -and $r.obj.sessionId) { $r.obj.sessionId } else { "(未知)" }))
      [void]$sb.AppendLine("- 工作区: " + $ws)
      if ($cfgWarnStr) { [void]$sb.AppendLine("- 配置提示: " + $cfgWarnStr) }
      if ($gitCtx.isRepo) {
        [void]$sb.AppendLine("")
        [void]$sb.AppendLine("### git status --short")
        [void]$sb.AppendLine('```')
        [void]$sb.AppendLine($gitCtx.statusShort)
        [void]$sb.AppendLine('```')
        [void]$sb.AppendLine("### git diff --stat")
        [void]$sb.AppendLine('```')
        [void]$sb.AppendLine($gitCtx.diffStat)
        [void]$sb.AppendLine('```')
        [void]$sb.AppendLine("### git diff HEAD")
        [void]$sb.AppendLine('```diff')
        [void]$sb.AppendLine($gitCtx.diffHead)
        [void]$sb.AppendLine('```')
      }
      $report = $sb.ToString()
      $structuredValid = $false
      $structuredJson = ""
      if ($useStructured -and $finalText) {
        $candidate = $finalText.Trim()
        if ($candidate -match '(?s)```(?:json)?\s*(\{.*\})\s*```') {
          $candidate = $Matches[1].Trim()
        } else {
          $firstBrace = $candidate.IndexOf('{')
          $lastBrace = $candidate.LastIndexOf('}')
          if ($firstBrace -ge 0 -and $lastBrace -gt $firstBrace) {
            $candidate = $candidate.Substring($firstBrace, $lastBrace - $firstBrace + 1).Trim()
          }
        }
        try {
          $parsedJson = $candidate | ConvertFrom-Json
          $missingKeys = @()
          foreach ($rk in $schemaRequired) {
            if (-not ($parsedJson.PSObject.Properties.Name -contains $rk)) { $missingKeys += $rk }
          }
          if ($missingKeys.Count -eq 0) {
            $structuredValid = $true
            $structuredJson = $candidate
            Write-Output ("==> [WorkBuddy] 结构化 JSON 报告校验通过（schema=" + (Split-Path -Leaf $schemaPath) + "）")
          } else {
            Write-Output ("==> [WorkBuddy] 警告：结构化报告缺少必填字段: " + ($missingKeys -join ", "))
          }
        } catch {
          Write-Output "==> [WorkBuddy] 警告：结构化报告非合法 JSON，已保留完整原始输出"
        }
      }

      if ($OutputFile) {
        if ($structuredValid -and $structuredJson) {
          [System.IO.File]::WriteAllText($OutputFile, $structuredJson, $utf8NoBom)
        } else {
          [System.IO.File]::WriteAllText($OutputFile, $report, $utf8NoBom)
        }
      }

      $succeeded = ($r.code -eq 0 -and $(if ($r.obj) { $r.obj.ok } else { $false }))
      $newSid = if ($r.obj -and $r.obj.sessionId) { [string]$r.obj.sessionId } else { $effectiveSession }
      # 严格防串标题：仅当本次确实是原位续聊同一个旧会话（newSid == oldBoundSid）时才沿用旧标题；
      # 新建会话（execute）或分叉新会话（fork）绝不继承旧标题，交由 sync-db 从新 .jsonl 自动提取！
      $sameAsOldSession = ($Kind -eq "resume") -and $newSid -and $oldBoundSid -and ($newSid -eq $oldBoundSid)
      $resolvedTitle = if ($SessionTitle) {
        $SessionTitle
      } elseif ($sameAsOldSession -and $boundEntry -and $boundEntry.session_title) {
        [string]$boundEntry.session_title
      } else {
        ""
      }

      # 写入伴生 <OutputFile>.session_id，后续 resume 可零参数精准接续
      if ($sessionFile -and $newSid) {
        if ($Kind -ne "fork" -or $newSid -ne $forkSourceSessionId) {
          [System.IO.File]::WriteAllText($sessionFile, "$newSid`n", $utf8NoBom)
        }
      }

      if ($succeeded -and $newSid) {
        $syncArgs = @("sync-db", "--session", $newSid, "--cwd", $ws, "--status", "completed")
        if ($resolvedTitle) { $syncArgs += @("--title", $resolvedTitle) }
        if ($effectiveModel) { $syncArgs += @("--model", $effectiveModel) }
        if ($effectiveEffort) { $syncArgs += @("--effort", $effectiveEffort) }
        if ($effectiveContextWindow -and ($effectiveContextWindow -match '^\d+$')) { $syncArgs += @("--context-window", $effectiveContextWindow) }
        $syncRes = Invoke-Gw $syncArgs
        if ($syncRes.code -eq 0 -and $syncRes.obj -and $syncRes.obj.ok -and (-not $syncRes.obj.skipped)) {
          if (-not $resolvedTitle -and $syncRes.obj.title) { $resolvedTitle = [string]$syncRes.obj.title }
          Write-Output ("==> [WorkBuddy] 已同步桌面端索引 (action=" + $syncRes.obj.action + " session=" + $newSid + ")")
        }
      }

      $usageStr = ""
      if ($r.obj -and $r.obj.usage) {
        try {
          $inT = $r.obj.usage.inputTokens
          $outT = $r.obj.usage.outputTokens
          if ($inT -or $outT) { $usageStr = "tokens: in=$inT out=$outT" }
        } catch {}
      }
      $creditVal = 0.0
      if ($r.obj -and $null -ne $r.obj.credit) {
        try { $creditVal = [double]$r.obj.credit } catch {}
      }

      Set-RunEntry @{
        status = $(if ($succeeded) { "done" } else { "error" })
        runner_pid = $null
        finished_at = [DateTimeOffset]::UtcNow.ToUnixTimeSeconds()
        duration_s = $durationS
        exit_code = $r.code
        auth_required = $false
        session = $newSid
        session_id = $newSid
        session_title = $resolvedTitle
        context_window = $ctxInt
        config_warnings = $cfgWarnStr
        usage = $usageStr
        credit = $creditVal
        git_status = $gitCtx.statusShort
        git_diff_stat = $gitCtx.diffStat
        summary_preview = $finalText.Substring(0, [Math]::Min(600, $finalText.Length))
      }

      Write-Output $report
      if ($useWorktree) { Write-Output ("==> [WorkBuddy] 隔离工作区: " + $ws + "（验收后运行 cleanup-worktree 清理）") }
      if (-not $succeeded) { $taskExitCode = 1 } else { $taskExitCode = 0 }
    }
  } finally {
    $shouldStop = $EphemeralGateway.IsPresent -and (-not $authRequiredAbort)
    if ($gw -and $startedHere -and $shouldStop) { Stop-WbGateway $gw }
    # 静默滚动清理 48h 之前的旧临时日志，防目录膨胀
    try { Invoke-Gw @("cleanup", "--max-age-hours", "48", "--keep", "30") | Out-Null } catch {}
  }
  exit $taskExitCode
}

function Invoke-InitShared {
  $ws = $WorkspaceDir
  if (-not $ws -or -not (Test-Path -LiteralPath $ws)) { [Console]::Error.WriteLine("ERROR: 需要有效工作区"); exit 2 }
  $agents = Join-Path $ws "AGENTS.md"
  if (-not (Test-Path -LiteralPath $agents)) {
    $content = @"
# AGENTS.md

本文件供 Antigravity 与 WorkBuddy 双端共享项目约定。

## 技术栈与约定
- （补充：框架、目录规范、命名约定、错误处理风格）

## 常用命令
- 构建：
- 测试：
- Lint：

## 红线
- 不得擅自 git commit / push / reset --hard。
- 不得修改与本任务无关的文件。
"@
    [System.IO.File]::WriteAllText($agents, $content, $utf8NoBom)
    Write-Output ("已创建 " + $agents)
  } else {
    Write-Output ("已存在，跳过 " + $agents)
  }
  $stateDir = Join-Path $ws ".agents"
  if (-not (Test-Path -LiteralPath $stateDir)) { New-Item -ItemType Directory -Path $stateDir -Force | Out-Null }
  $state = Join-Path $stateDir "state.md"
  if (-not (Test-Path -LiteralPath $state)) {
    $body = "# 共享状态`n`n- 更新于: " + (Get-Date -Format "yyyy-MM-dd HH:mm") + "`n- 当前里程碑:`n- 最近改动:`n- 遗留问题:`n"
    [System.IO.File]::WriteAllText($state, $body, $utf8NoBom)
    Write-Output ("已创建 " + $state)
  } else {
    Write-Output ("已存在，跳过 " + $state)
  }
  exit 0
}

function Invoke-CleanupWorktree([string]$Path) {
  if (-not $Path) { [Console]::Error.WriteLine("ERROR: 需要 worktree 路径"); exit 2 }
  if (-not (Test-Path -LiteralPath $Path)) { Write-Output ("路径不存在，跳过: " + $Path); exit 0 }
  $git = Get-Command git -ErrorAction SilentlyContinue
  if (-not $git) { [Console]::Error.WriteLine("ERROR: 未找到 git"); exit 2 }
  $absPath = Resolve-LongPath $Path
  $mainRepo = ""
  $branch = ""
  Push-Location -LiteralPath $absPath
  try {
    $dirty = ((& git status --porcelain 2>$null) -join "").Trim()
    if ($dirty -and -not $Force) {
      [Console]::Error.WriteLine("ERROR: worktree 有未提交改动，拒绝清理。确认后加 -Force。")
      exit 2
    }
    $commonDir = ((& git rev-parse --git-common-dir 2>$null) -join "").Trim()
    if ($commonDir) {
      if (-not [System.IO.Path]::IsPathRooted($commonDir)) {
        $commonDir = [System.IO.Path]::GetFullPath((Join-Path $absPath $commonDir))
      }
      $mainRepo = Split-Path -Parent $commonDir
    }
    $branch = ((& git rev-parse --abbrev-ref HEAD 2>$null) -join "").Trim()
  } finally { Pop-Location }
  if (-not $mainRepo -or -not (Test-Path -LiteralPath $mainRepo)) {
    [Console]::Error.WriteLine("ERROR: 无法定位 worktree 所属主仓库: " + $absPath)
    exit 1
  }
  $gitArgs = @("-C", $mainRepo, "worktree", "remove")
  if ($Force) { $gitArgs += "--force" }
  $gitArgs += $absPath
  & git @gitArgs
  if ($LASTEXITCODE -ne 0) { [Console]::Error.WriteLine("ERROR: git worktree remove 失败"); exit 1 }
  if ($DeleteBranch) {
    $targetBranch = if ($branch -and $branch -ne "HEAD") { $branch } else { Split-Path -Leaf $absPath }
    $delFlag = if ($Force) { "-D" } else { "-d" }
    & git -C $mainRepo branch $delFlag $targetBranch *> $null
  }
  Write-Output ("已清理 worktree: " + $absPath)
  exit 0
}

# ---------------------------------------------------------------- 分发

switch ($Mode) {
  "doctor" { Invoke-Doctor }
  "login" { Invoke-Login }
  "list-options" { Invoke-ListOptions }
  "sync-options" { Invoke-SyncOptions }
  "list-projects" { Invoke-ListProjects }
  "list-sessions" { Invoke-ListSessions }
  "show-session" {
    $sid = if ($Session) { $Session } else { $WorkspaceDir }
    Invoke-ShowSession $sid
  }
  "set-status" { Invoke-SetStatus $Status }
  "execute" { Invoke-AgentTask "execute" }
  "review" { Invoke-AgentTask "review" }
  "resume" { Invoke-AgentTask "resume" }
  "fork" { Invoke-AgentTask "fork" }
  "init-shared" { Invoke-InitShared }
  "cleanup-worktree" { Invoke-CleanupWorktree $WorkspaceDir }
  "cleanup" { Invoke-Cleanup }
}
