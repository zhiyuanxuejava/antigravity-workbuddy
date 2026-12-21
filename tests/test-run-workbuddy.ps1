#!/usr/bin/env pwsh
<#
  antigravity-workbuddy 冒烟与全链路回归测试。
  用法: pwsh -NoProfile -File tests/test-run-workbuddy.ps1 [-Installed]
#>

[CmdletBinding()]
param(
  [switch]$Installed,
  [string]$WorkspaceDir = (Get-Location).Path
)

$ErrorActionPreference = "Continue"
$root = Split-Path -Parent (Split-Path -Parent $MyInvocation.MyCommand.Path)
$script:TestState = Join-Path ([System.IO.Path]::GetTempPath()) ("wb-test-state-" + $PID)
New-Item -ItemType Directory -Path $script:TestState -Force | Out-Null
$env:WORKBUDDY_STATE_DIR = $script:TestState
$base = if ($Installed) { Join-Path $HOME ".gemini\config\plugins\workbuddy-collaborator" } else { Join-Path $root "plugin" }
$runner = Join-Path $base "skills\workbuddy\scripts\run-workbuddy.ps1"
$runnerSh = Join-Path $base "skills\workbuddy\scripts\run-workbuddy.sh"
$gw = Join-Path $base "skills\workbuddy\scripts\wb-gateway.mjs"
$psExe = if (Get-Command pwsh -ErrorAction SilentlyContinue) { "pwsh" } else { "powershell" }
$node = (Get-Command node -ErrorAction SilentlyContinue).Source
if (-not $node -and $env:ProgramFiles) {
  $pNode = Join-Path $env:ProgramFiles "nodejs\node.exe"
  if (Test-Path -LiteralPath $pNode) { $node = $pNode }
}

$pass = 0
$fail = 0
$failed = @()

function T([string]$name, [scriptblock]$Check) {
  try {
    $r = & $Check
    if ($r -eq $true) {
      $script:pass++
      Write-Output ("  PASS  " + $name)
    } else {
      $script:fail++
      $script:failed += $name
      Write-Output ("  FAIL  " + $name + "  -> " + $r)
    }
  } catch {
    $script:fail++
    $script:failed += $name
    Write-Output ("  FAIL  " + $name + "  -> " + $_.Exception.Message)
  }
}

Write-Output "== antigravity-workbuddy smoke tests =="
Write-Output ("base: " + $base)
Write-Output ""

T "plugin.json 合法且含有效版本号" {
  $p = Join-Path $base "plugin.json"
  if (-not (Test-Path -LiteralPath $p)) { return "missing plugin.json" }
  $j = Get-Content -LiteralPath $p -Raw | ConvertFrom-Json
  if ($j.name -ne "workbuddy-collaborator") { return "bad name: " + $j.name }
  if (-not $j.version) { return "missing version" }
  return $true
}

T "hooks.json 合法" {
  $p = Join-Path $base "hooks.json"
  $null = Get-Content -LiteralPath $p -Raw | ConvertFrom-Json
  return $true
}

T "sidecar.json 声明 web ui" {
  $p = Join-Path $base "sidecars\workbuddy-console\sidecar.json"
  $j = Get-Content -LiteralPath $p -Raw | ConvertFrom-Json
  if (-not $j.has_web_ui) { return "has_web_ui false" }
  if (-not $j.ui_config.views[0].path) { return "missing view path" }
  return $true
}

T "控制台与跨平台脚本资源存在" {
  foreach ($f in @("sidecars\workbuddy-console\server.mjs", "sidecars\workbuddy-console\index.html", "skills\workbuddy\scripts\run-workbuddy.sh", "skills\workbuddy\scripts\telemetry-hook.mjs")) {
    if (-not (Test-Path -LiteralPath (Join-Path $base $f))) { return "missing " + $f }
  }
  return $true
}

T "SKILL.md 占位符状态正确（源码带模板占位符，已安装无残留）" {
  $p = Join-Path $base "skills\workbuddy\SKILL.md"
  $t = Get-Content -LiteralPath $p -Raw
  if ($Installed) {
    if ($t.Contains("<USER_HOME>")) { return "installed contains <USER_HOME>" }
    if ($t.Contains("<PS_EXE>")) { return "installed contains <PS_EXE>" }
  } else {
    if (-not $t.Contains("<USER_HOME>")) { return "source template missing <USER_HOME>" }
  }
  return $true
}

T "SKILL.md frontmatter name=workbuddy" {
  $p = Join-Path $base "skills\workbuddy\SKILL.md"
  $t = Get-Content -LiteralPath $p -Raw
  return ($t -match "(?m)^name:\s*workbuddy\s*$")
}

T "执行器 PowerShell 语法可解析" {
  $tok = $null; $errs = $null
  $null = [System.Management.Automation.Language.Parser]::ParseFile($runner, [ref]$tok, [ref]$errs)
  if ($errs.Count -gt 0) { return ($errs[0].Message) }
  return $true
}

T "executor 非法模式时报错（非 0 退出）" {
  & $psExe -NoProfile -ExecutionPolicy Bypass -NonInteractive -File $runner __invalid_mode__ 2>$null | Out-Null
  return ($LASTEXITCODE -ne 0)
}

T "list-options 输出模型、efforts 与 context_windows" {
  $o = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $runner list-options 2>&1) -join "`n"
  if ($o -notmatch "models") { return "no models line" }
  if ($o -notmatch "efforts:") { return "no efforts line" }
  if ($o -notmatch "context_windows:") { return "no context_windows line" }
  return $true
}

T "list-sessions 返回表格或空提示" {
  $o = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $runner list-sessions $WorkspaceDir -Limit 3 2>&1) -join "`n"
  return (($o -match "会话 ID" -and $o -match "\|") -or ($o -match "没有 WorkBuddy 会话"))
}

T "set-status 写入 schema_version=2 + ContextWindow 且统一使用 status.json.write.lock" {
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $runner set-status -Status ready -WorkspaceDir $WorkspaceDir -ConvId "conv-test-smoke" -Model "deepseek-v4.1-flash" -Effort "enabled" -ContextWindow "300000" 2>$null | Out-Null
  $p = Join-Path $script:TestState "status.json"
  if (-not (Test-Path -LiteralPath $p)) { return "status.json missing" }
  if (Test-Path -LiteralPath (Join-Path $script:TestState "status.lock")) { return "legacy status.lock should not be created" }
  $j = Get-Content -LiteralPath $p -Raw | ConvertFrom-Json
  if ($j.schema_version -ne 2) { return "schema_version=" + $j.schema_version }
  if (-not $j.runs."conv-test-smoke") { return "run entry missing" }
  if ($j.runs."conv-test-smoke".model -ne "deepseek-v4.1-flash") { return "model not saved" }
  if ($j.runs."conv-test-smoke".effort -ne "enabled") { return "effort not saved" }
  if ([int]$j.runs."conv-test-smoke".context_window -ne 300000) { return "context_window not saved: " + $j.runs."conv-test-smoke".context_window }
  return $true
}

T "antigravity-only 禁止 execute 并退出码 5" {
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $runner set-status -Status ready -WorkspaceDir $WorkspaceDir -ConvId "conv-test-agy" -Model "antigravity-only" 2>$null | Out-Null
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $runner execute $WorkspaceDir -ConvId "conv-test-agy" -Prompt "noop" 2>$null | Out-Null
  return ($LASTEXITCODE -eq 5)
}

T "execute -Image 缺图时 fail-closed 退出码 2" {
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $runner execute $WorkspaceDir -Prompt "noop" -Image "C:\nonexistent-wb-img-999.png" *> $null
  if ($LASTEXITCODE -ne 2) { return "expected exit 2, got $LASTEXITCODE" }
  return $true
}

T "execute -Schema 不存在时退出码 2 拦截" {
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $runner execute $WorkspaceDir -Prompt "noop" -Schema "C:\nonexistent-wb-schema-999.json" *> $null
  if ($LASTEXITCODE -ne 2) { return "expected exit 2, got $LASTEXITCODE" }
  return $true
}

T "cleanup 子命令清理过期临时产物" {
  $oldEv = Join-Path $script:TestState "wb-events-stale-test.jsonl"
  [System.IO.File]::WriteAllText($oldEv, "{}`n")
  (Get-Item -LiteralPath $oldEv).LastWriteTime = (Get-Date).AddHours(-72)
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $runner cleanup 2>&1 | Out-Null
  if ($LASTEXITCODE -ne 0) { return "cleanup exit=$LASTEXITCODE" }
  if (Test-Path -LiteralPath $oldEv) { return "stale event file was not removed" }
  return $true
}

$script:HasWorkBuddyCli = $false
try {
  $docProbe = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $runner doctor 2>&1) -join "`n"
  if ($docProbe -match "\[OK\s+\] CLI 入口") { $script:HasWorkBuddyCli = $true }
} catch {}

T "doctor 秒级体检通过（含 auth-status 与 ensure-junction）" {
  $out = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $runner doctor 2>&1) -join "`n"
  if (-not $script:HasWorkBuddyCli) {
    # CI / 无桌面端环境仅校验 doctor 输出结构完整且明确报告未找到 CLI
    if ($out -notmatch "antigravity-workbuddy doctor") { return "missing doctor header: $out" }
    if ($out -notmatch "双端会话同步链接") { return "missing junction line in doctor: $out" }
    return $true
  }
  if ($LASTEXITCODE -ne 0) { return "doctor failed ($LASTEXITCODE): $out" }
  if ($out -notmatch "独立持久化凭证|独立网关") { return "missing auth-status line in doctor: $out" }
  if ($out -notmatch "双端会话同步链接") { return "missing junction line in doctor: $out" }
  return $true
}

T "wb-gateway 未知命令退出码非 0" {
  & $node $gw nope 2>$null | Out-Null
  return ($LASTEXITCODE -ne 0)
}

T "sync-db 隔离 SQLite 插入/更新幂等、space_id 分组绑定与开关生效" {
  $tmpDb = Join-Path $script:TestState "test-workbuddy.db"
  $initScript = @'
const { DatabaseSync } = require("node:sqlite");
const db = new DatabaseSync(process.argv[2]);
db.exec(`CREATE TABLE spaces (
  id TEXT PRIMARY KEY, name TEXT, primary_folder_path TEXT, create_folder_path TEXT,
  status TEXT, deleted_at INTEGER, created_at INTEGER, updated_at INTEGER, last_activity_at INTEGER
)`);
db.exec(`CREATE TABLE space_folders (
  space_id TEXT, path TEXT, sort_order INTEGER, type TEXT, display_name TEXT
)`);
db.exec(`CREATE TABLE sessions (
  id TEXT PRIMARY KEY, cwd TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT, custom_title TEXT,
  status TEXT NOT NULL DEFAULT 'Pending', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  last_activity_at INTEGER, deleted_at INTEGER, is_playground INTEGER NOT NULL DEFAULT 0,
  source_mode TEXT, is_background_automation INTEGER, mode TEXT, model TEXT, permission_mode TEXT,
  use_sandbox_cli INTEGER, addon_selection TEXT, context_window INTEGER, thought_level TEXT,
  transport TEXT NOT NULL DEFAULT 'local', unread INTEGER NOT NULL DEFAULT 0, space_id TEXT
)`);
db.prepare("INSERT INTO spaces (id,name,primary_folder_path,create_folder_path,status,deleted_at,created_at,updated_at,last_activity_at) VALUES ('space-demo','demo',NULL,'C:\\repo\\demo','active',-1,1,1,1)").run();
db.prepare("INSERT INTO sessions (id,cwd,user_id,title,status,created_at,updated_at,is_playground,space_id) VALUES ('seed-1','C:/repo','u-seed','seed','completed',1,1,0,NULL)").run();
db.prepare("INSERT INTO sessions (id,cwd,user_id,title,status,created_at,updated_at,is_playground,space_id) VALUES ('seed-orphan','C:/repo/demo','u-seed','orphan','completed',1,1,0,NULL)").run();
db.prepare("INSERT INTO sessions (id,cwd,user_id,title,status,created_at,updated_at,deleted_at,is_playground,space_id) VALUES ('seed-del','C:/repo','u-seed','del','completed',1,1,123,0,NULL)").run();
db.prepare("INSERT INTO sessions (id,cwd,user_id,title,status,created_at,updated_at,is_playground,space_id) VALUES ('seed-arc','C:/repo','u-seed','arc','archived',1,1,0,NULL)").run();
db.close();
'@
  $initFile = Join-Path $script:TestState "init-db.cjs"
  [System.IO.File]::WriteAllText($initFile, $initScript, [System.Text.UTF8Encoding]::new($false))
  & $node $initFile $tmpDb 2>$null | Out-Null
  $ex = ((& $node $gw excluded-sessions --db $tmpDb 2>$null) -join "") | ConvertFrom-Json
  if (-not $ex.ok -or ($ex.excluded -notcontains "seed-del") -or ($ex.excluded -notcontains "seed-arc") -or ($ex.excluded -contains "seed-1")) { return "excluded-sessions failed: " + ($ex | ConvertTo-Json -Compress) }
  $rDel = ((& $node $gw sync-db --session "seed-del" --cwd "C:/repo" --db $tmpDb 2>$null) -join "") | ConvertFrom-Json
  if (-not $rDel.ok -or -not $rDel.skipped -or $rDel.reason -ne "session_deleted") { return "sync-db revived deleted session" }
  $r1 = ((& $node $gw sync-db --session "acp-test-1" --cwd "C:\repo\demo" --title "ACP 标题" --model "deepseek-v4.1-flash" --effort "high" --context-window 300000 --db $tmpDb 2>$null) -join "") | ConvertFrom-Json
  if (-not $r1.ok -or $r1.action -ne "inserted" -or $r1.cwd -ne "C:/repo/demo" -or $r1.spaceId -ne "space-demo") { return "insert failed: " + ($r1 | ConvertTo-Json -Compress) }
  $r2 = ((& $node $gw sync-db --session "acp-test-1" --cwd "C:\repo\demo" --model "glm-5.4" --effort "low" --db $tmpDb 2>$null) -join "") | ConvertFrom-Json
  if (-not $r2.ok -or $r2.action -ne "updated" -or $r2.title -ne "ACP 标题" -or $r2.spaceId -ne "space-demo") { return "update failed: " + ($r2 | ConvertTo-Json -Compress) }
  $rBackfill = ((& $node $gw sync-db --session "seed-orphan" --cwd "C:/repo/demo" --db $tmpDb 2>$null) -join "") | ConvertFrom-Json
  if (-not $rBackfill.ok -or $rBackfill.action -ne "updated" -or $rBackfill.spaceId -ne "space-demo") { return "backfill space_id failed: " + ($rBackfill | ConvertTo-Json -Compress) }
  $prevSync = $env:WORKBUDDY_SYNC_DESKTOP_DB
  $env:WORKBUDDY_SYNC_DESKTOP_DB = "0"
  try {
    $r3 = ((& $node $gw sync-db --session "acp-test-2" --cwd "C:\repo\demo" --db $tmpDb 2>$null) -join "") | ConvertFrom-Json
  } finally {
    if ($null -eq $prevSync) { Remove-Item Env:WORKBUDDY_SYNC_DESKTOP_DB -ErrorAction SilentlyContinue } else { $env:WORKBUDDY_SYNC_DESKTOP_DB = $prevSync }
  }
  if (-not $r3.ok -or -not $r3.skipped) { return "disable env failed" }
  return $true
}

T "cleanup-worktree 跨目录脏区保护(退出2)与 -Force -DeleteBranch 清理" {
  $git = Get-Command git -ErrorAction SilentlyContinue
  if (-not $git) { return $true }
  $repoTmp = Join-Path $script:TestState "wt-repo"
  $wtTmp = Join-Path $script:TestState "wt-child"
  New-Item -ItemType Directory -Path $repoTmp -Force | Out-Null
  & git -C $repoTmp init -q
  & git -C $repoTmp config user.email "t@t.local"
  & git -C $repoTmp config user.name "t"
  [System.IO.File]::WriteAllText((Join-Path $repoTmp "a.txt"), "hi")
  & git -C $repoTmp add a.txt
  & git -C $repoTmp commit -q -m "init"
  & git -C $repoTmp worktree add -q -b wt-smoke-branch $wtTmp
  [System.IO.File]::WriteAllText((Join-Path $wtTmp "dirty.txt"), "dirty")
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $runner cleanup-worktree $wtTmp *> $null
  $rcDirty = $LASTEXITCODE
  & $psExe -NoProfile -ExecutionPolicy Bypass -File $runner cleanup-worktree $wtTmp -Force -DeleteBranch *> $null
  $rcForce = $LASTEXITCODE
  if ($rcDirty -ne 2) { return "expected dirty exit 2, got $rcDirty" }
  if ($rcForce -ne 0) { return "expected force exit 0, got $rcForce" }
  if (Test-Path -LiteralPath $wtTmp) { return "worktree directory still exists after -Force" }
  return $true
}

T "list-sessions 支持 -All / -Offset / -Unassigned" {
  $outAll = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $runner list-sessions -All -Limit 3 -Offset 1 2>&1) -join "`n"
  if ($LASTEXITCODE -ne 0) { return "list-sessions -All failed: $outAll" }
  $outUn = (& $psExe -NoProfile -ExecutionPolicy Bypass -File $runner list-sessions -Unassigned -Limit 3 2>&1) -join "`n"
  if ($LASTEXITCODE -ne 0) { return "list-sessions -Unassigned failed: $outUn" }
  return $true
}

T "网关 start(含 isolated_file)/零管道句柄泄漏/reuse/health/live/auth/login-url/stop 全链路" {
  if (-not $script:HasWorkBuddyCli) {
    Write-Output "    (skip: WorkBuddy CLI not installed on this runner)"
    return $true
  }
  # 通过子 PowerShell 捕获 2>&1 拉起网关且不在子进程内停掉网关，验证不会因 Win32 句柄继承卡死等待 EOF
  $out = & $psExe -NoProfile -ExecutionPolicy Bypass -Command "& '$node' '$gw' start --cwd '$WorkspaceDir' --port 19311 --permission-mode plan --model deepseek-v4.1-flash --effort low --timeout-ms 45000" 2>&1
  $obj = (($out | Where-Object { $_ -is [string] -and $_.Trim().StartsWith("{") }) -join "") | ConvertFrom-Json
  if (-not $obj.ok) { return "start failed: " + ($out -join "`n") }
  if (-not $obj.password) { return "missing bearer password" }
  $stopErr = ""
  try {
    # 5.13+ 应走 isolated_file 独立持久化认证模式
    if ($obj.authMode -and $obj.authMode -ne "isolated_file" -and $obj.authMode -ne "in_memory") {
      return "unexpected authMode: " + $obj.authMode
    }
    # 同工作区不同模型调用 start 必须复用同一网关（不新起进程）
    $out2 = & $node $gw start --cwd $WorkspaceDir --port 19312 --permission-mode acceptEdits --model glm-5.4 --effort high --timeout-ms 20000 2>$null
    $obj2 = ($out2 -join "") | ConvertFrom-Json
    if (-not $obj2.ok -or -not $obj2.reused -or [int]$obj2.pid -ne [int]$obj.pid) {
      return "workspace gateway reuse failed: " + ($out2 -join "")
    }
    $h = ((& $node $gw health --port $obj.port --password $obj.password 2>$null) -join "") | ConvertFrom-Json
    if (-not $h.ok) { return "health failed" }
    $l = ((& $node $gw live --port $obj.port --password $obj.password 2>$null) -join "") | ConvertFrom-Json
    if (-not $l.ok) { return "live failed" }
    $a = ((& $node $gw auth --port $obj.port --password $obj.password 2>$null) -join "") | ConvertFrom-Json
    if (-not $a.ok) { return "auth failed" }
    $lu = ((& $node $gw login-url --port $obj.port --password $obj.password 2>$null) -join "") | ConvertFrom-Json
    if (-not $lu.ok -or -not $lu.authUrl) { return "login-url failed: " + ($lu | ConvertTo-Json -Compress) }
  } finally {
    $stRaw = (& $node $gw stop --pid $obj.pid 2>$null) -join ""
    try {
      $st = $stRaw | ConvertFrom-Json
      if (-not $st.ok) { $stopErr = "stop failed: " + $stRaw }
    } catch {
      $stopErr = "stop parse failed: " + $stRaw
    }
  }
  if ($stopErr) { return $stopErr }
  return $true
}

# 清理临时测试目录
try { Remove-Item -LiteralPath $script:TestState -Recurse -Force -ErrorAction SilentlyContinue } catch {}

Write-Output ""
Write-Output ("结果: " + $pass + " 通过, " + $fail + " 失败")
if ($fail -gt 0) {
  Write-Output ("失败项: " + ($failed -join "; "))
  exit 1
}
exit 0
