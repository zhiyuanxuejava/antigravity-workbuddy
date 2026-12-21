#!/usr/bin/env pwsh
<#
.SYNOPSIS
  One-command installer for antigravity-workbuddy on Windows (PowerShell).
.DESCRIPTION
  Installs the workbuddy-collaborator plugin into $HOME\.gemini\config\plugins\workbuddy-collaborator,
  replaces <USER_HOME> and <PS_EXE> placeholders, configures the cbhome\projects -> ~/.workbuddy\projects
  directory junction, cleans stale gateway caches, and syncs live model/project snapshots.
  Never modifies user settings or workspace code under ~/.workbuddy.

  Note: Staging happens under system TEMP rather than inside plugins/ because Antigravity
  recursively watches plugins/ and would hold directory handles during atomic replacement.
.EXAMPLE
  .\install.ps1 -DryRun
  .\install.ps1
  .\install.ps1 -Symlink
  .\install.ps1 -Uninstall
#>

[CmdletBinding()]
param(
  [string]$TargetHome = $HOME,
  [switch]$DryRun,
  [switch]$Uninstall,
  [switch]$Symlink
)

$ErrorActionPreference = "Stop"

$pluginRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$srcDir = Join-Path $pluginRoot "plugin"
$destDir = Join-Path $TargetHome ".gemini\config\plugins\workbuddy-collaborator"

if (-not (Test-Path -LiteralPath $srcDir)) {
  if (Test-Path -LiteralPath (Join-Path $pluginRoot "plugin.json")) { $srcDir = $pluginRoot }
  else { Write-Error "找不到 plugin 目录: $srcDir"; exit 1 }
}

function Resolve-NodeExe {
  if ($env:WORKBUDDY_NODE_BIN -and (Test-Path -LiteralPath $env:WORKBUDDY_NODE_BIN)) { return $env:WORKBUDDY_NODE_BIN }
  $cmd = Get-Command node -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  $candidates = @()
  if ($env:ProgramFiles) { $candidates += (Join-Path $env:ProgramFiles "nodejs\node.exe") }
  if ($env:LOCALAPPDATA) { $candidates += (Join-Path $env:LOCALAPPDATA "Programs\nodejs\node.exe") }
  $wbNodeRoot = Join-Path $TargetHome ".workbuddy\binaries\node\versions"
  if (Test-Path -LiteralPath $wbNodeRoot -PathType Container) {
    Get-ChildItem -LiteralPath $wbNodeRoot -Directory -ErrorAction SilentlyContinue |
      Sort-Object Name -Descending |
      ForEach-Object { $candidates += (Join-Path $_.FullName "node.exe") }
  }
  foreach ($c in $candidates) {
    if ($c -and (Test-Path -LiteralPath $c -PathType Leaf)) { return $c }
  }
  return ""
}

function Stop-SidecarFor([string]$Dir) {
  try {
    $needle = Join-Path $Dir "sidecars\workbuddy-console\server.mjs"
    Get-CimInstance Win32_Process -Filter "Name = 'node.exe'" -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandLine -and $_.CommandLine.Contains($needle) } |
      ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }

    # Antigravity 实际会用 Antigravity.exe (--import=.../sidecar_sdk/register_loader.js server.mjs) 拉起 sidecar，
    # 命令行里只有 server.mjs 而无目录名；从 sidecar.log 读最新监听端口反查 PID 并校验命令行后精准终止。
    $logFile = Join-Path $TargetHome ".gemini\antigravity\sidecar_data\workbuddy-collaborator\workbuddy-console\logs\sidecar.log"
    if (Test-Path -LiteralPath $logFile) {
      $lines = Get-Content -LiteralPath $logFile -Tail 40 -ErrorAction SilentlyContinue
      $lastPort = ""
      foreach ($ln in $lines) {
        if ($ln -match "listening on 127\.0\.0\.1:(\d+)") { $lastPort = $Matches[1] }
      }
      if ($lastPort) {
        $conns = Get-NetTCPConnection -LocalPort ([int]$lastPort) -State Listen -ErrorAction SilentlyContinue
        foreach ($c in $conns) {
          $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($c.OwningProcess)" -ErrorAction SilentlyContinue
          if ($proc -and $proc.CommandLine -and $proc.CommandLine.Contains("register_loader.js") -and $proc.CommandLine.Contains("server.mjs")) {
            Stop-Process -Id $proc.ProcessId -Force -ErrorAction SilentlyContinue
          }
        }
      }
    }
    Start-Sleep -Milliseconds 300
  } catch {}
}

function Remove-WithRetry([string]$Path, [int]$Attempts = 5) {
  for ($i = 0; $i -lt $Attempts; $i++) {
    try {
      if (Test-Path -LiteralPath $Path) { Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction Stop }
      return $true
    } catch {
      Start-Sleep -Milliseconds 400
    }
  }
  return (-not (Test-Path -LiteralPath $Path))
}

if ($Uninstall) {
  if ($DryRun) { Write-Output "[DRY-RUN] 将停止 sidecar 并删除: $destDir"; exit 0 }
  Stop-SidecarFor $destDir
  if (Test-Path -LiteralPath $destDir) {
    if (-not (Remove-WithRetry $destDir)) { Write-Error "删除失败（目录被占用），请关闭 Antigravity 后重试: $destDir"; exit 1 }
    Write-Output "==> 已卸载: $destDir"
  } else {
    Write-Output "==> 未安装（目录不存在）: $destDir"
  }
  exit 0
}

$psExe = if (Get-Command pwsh -ErrorAction SilentlyContinue) { "pwsh" } else { "powershell" }
$nodeExe = Resolve-NodeExe
$runnerPath = Join-Path $destDir "skills\workbuddy\scripts\run-workbuddy.ps1"
$gwPath = Join-Path $destDir "skills\workbuddy\scripts\wb-gateway.mjs"
$runnerCmd = "$psExe -NoProfile -ExecutionPolicy Bypass -File `"$runnerPath`""

if ($DryRun) {
  Write-Output "[DRY-RUN] 源目录: $srcDir"
  Write-Output "[DRY-RUN] 目标目录: $destDir"
  Write-Output "[DRY-RUN] 暂存目录: `$env:TEMP\wb-stage-<pid>（刻意避开 plugins/，否则宿主会锁住暂存目录）"
  Write-Output "[DRY-RUN] 将替换 <USER_HOME> -> $TargetHome"
  Write-Output "[DRY-RUN] 将替换 <PS_EXE> -> $psExe"
  Write-Output "[DRY-RUN] 将自动执行 ensure-junction（双端共享 projects 目录联接）与 cleanup"
  Write-Output "[DRY-RUN] 将运行 sync-options 同步模型、上下文窗口与项目快照"
  exit 0
}

$stageDir = Join-Path $env:TEMP ("wb-stage-" + $PID)
if (Test-Path -LiteralPath $stageDir) { Remove-WithRetry $stageDir | Out-Null }
New-Item -ItemType Directory -Path $stageDir -Force | Out-Null

try {
  Copy-Item -Path (Join-Path $srcDir "*") -Destination $stageDir -Recurse -Force
  foreach ($f in @("install.ps1", "install.sh")) {
    $p = Join-Path $stageDir $f
    if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Force }
  }

  if ($Symlink) {
    $linkTargets = @(
      "plugin.json", "hooks.json",
      "sidecars\workbuddy-console\server.mjs", "sidecars\workbuddy-console\index.html",
      "skills\workbuddy\SKILL.md",
      "skills\workbuddy\resources\models.json",
      "skills\workbuddy\scripts\run-workbuddy.ps1",
      "skills\workbuddy\scripts\run-workbuddy.sh",
      "skills\workbuddy\scripts\wb-gateway.mjs",
      "skills\workbuddy\scripts\telemetry-hook.mjs"
    )
    foreach ($rel in $linkTargets) {
      $s = Join-Path $srcDir $rel
      $t = Join-Path $stageDir $rel
      if (Test-Path -LiteralPath $s) {
        if (Test-Path -LiteralPath $t) { Remove-Item -LiteralPath $t -Force }
        New-Item -ItemType SymbolicLink -Path $t -Target $s | Out-Null
      }
    }
    Write-Output "    Mode: -Symlink（开发用，脚本与 UI 实时生效）"
  }

  $utf8NoBom = [System.Text.UTF8Encoding]::new($false)
  foreach ($t in @((Join-Path $stageDir "skills\workbuddy\SKILL.md"), (Join-Path $stageDir "rules\AGENTS.md"))) {
    if (-not (Test-Path -LiteralPath $t)) { continue }
    $c = [System.IO.File]::ReadAllText($t, $utf8NoBom)
    $c = $c.Replace("<USER_HOME>", $TargetHome).Replace("<PS_EXE>", $psExe)
    [System.IO.File]::WriteAllText($t, $c, $utf8NoBom)
  }

  Stop-SidecarFor $destDir
  if (-not (Test-Path -LiteralPath $destDir)) {
    New-Item -ItemType Directory -Path $destDir -Force | Out-Null
  }

  # 就地覆盖而不是整目录替换：Antigravity 会监听/占用插件目录，
  # 整目录删除会失败；覆盖文件不会触碰目录句柄本身。
  Copy-Item -Path (Join-Path $stageDir "*") -Destination $destDir -Recurse -Force

  Write-Output "==> 插件已安装: $destDir"
} finally {
  Remove-WithRetry $stageDir | Out-Null
}

# 自动维护双端共享 projects Junction 与过期缓存清理
if ($nodeExe -and (Test-Path -LiteralPath $gwPath)) {
  try {
    $jOut = (& $nodeExe $gwPath ensure-junction 2>$null) -join ""
    if ($jOut) {
      $jj = $jOut | ConvertFrom-Json
      if ($jj.ok) { Write-Output "==> projects 双向共享联接: $($jj.status) ($($jj.linkPath) -> $($jj.target))" }
    }
  } catch {}
  try {
    $cOut = (& $nodeExe $gwPath cleanup 2>$null) -join ""
    if ($cOut) {
      $cj = $cOut | ConvertFrom-Json
      if ($cj.ok) { Write-Output "==> 运行时缓存清理: 死网关 $($cj.prunedGateways) 个，过期文件 $($cj.removedFiles) 个" }
    }
  } catch {}
}

# 同步本机模型、上下文窗口与项目快照
if (Test-Path -LiteralPath $runnerPath) {
  try { & $psExe -NoProfile -ExecutionPolicy Bypass -File $runnerPath sync-options | Out-Null } catch {}
}

Write-Output ""
Write-Output "下一步："
Write-Output "  1. 在 Antigravity 中重新加载窗口（或重启）以让右侧控制台加载新版本"
Write-Output "  2. 输入 /workbuddy 打开右侧控制台"
Write-Output "  3. 首次使用点击控制台内「一键获取登录链接」或执行 /workbuddy 登录"
Write-Output "     （WorkBuddy 5.13+ 支持独立隔离持久化凭证，登录一次即持久有效且不干扰桌面端）"
Write-Output "  4. 一键体检: $runnerCmd doctor"
Write-Output "  5. 清理缓存: $runnerCmd cleanup"
Write-Output "  6. 干净卸载: .\install.ps1 -Uninstall"
