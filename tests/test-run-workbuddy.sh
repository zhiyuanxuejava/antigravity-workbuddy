#!/usr/bin/env bash
# antigravity-workbuddy 跨平台 Bash 执行器与安装器回归测试（覆盖 macOS Bash 3.2 与 Linux）
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNNER="$ROOT/plugin/skills/workbuddy/scripts/run-workbuddy.sh"
INSTALLER="$ROOT/install.sh"

TMP_BASE="${TMPDIR:-/tmp}"
TEST_STATE="$(mktemp -d "${TMP_BASE%/}/wb-sh-test.XXXXXX")"
TEST_WB="$(mktemp -d "${TMP_BASE%/}/wb-cfg-test.XXXXXX")"
cleanup() {
  rm -rf "$TEST_STATE" "$TEST_WB" 2>/dev/null || true
}
trap cleanup EXIT
export WORKBUDDY_STATE_DIR="$TEST_STATE"
export WORKBUDDY_CONFIG_DIR="$TEST_WB"

PASS=0
FAIL=0

check() {
  local name="$1"
  shift
  if "$@"; then
    PASS=$((PASS + 1))
    echo "  PASS  $name"
  else
    FAIL=$((FAIL + 1))
    echo "  FAIL  $name"
  fi
}

echo "== antigravity-workbuddy bash smoke tests =="

check "run-workbuddy.sh 语法检查 (bash -n)" bash -n "$RUNNER"
check "install.sh 语法检查 (bash -n)" bash -n "$INSTALLER"
check "install.sh --dry-run 正常输出" bash -c "\"$INSTALLER\" --dry-run | grep -q 'DRY-RUN'"
check "list-options 输出模型、efforts 与 context_windows" bash -c "out=\"\$(bash \"$RUNNER\" list-options)\"; echo \"\$out\" | grep -q 'models:' && echo \"\$out\" | grep -q 'efforts:' && echo \"\$out\" | grep -q 'context_windows:'"

check "set-status 写入 schema_version=2 与 context_window（POSIX --kebab-case）" bash -c "
  bash \"$RUNNER\" set-status --status ready --workspace \"$ROOT\" --conv-id conv-sh-1 --model deepseek-v4.1-flash --effort enabled --context-window 300000 >/dev/null
  node -e '
    const fs = require(\"node:fs\");
    const j = JSON.parse(fs.readFileSync(process.argv[1], \"utf8\"));
    if (j.schema_version !== 2) process.exit(1);
    const e = j.runs[\"conv-sh-1\"];
    if (!e || e.model !== \"deepseek-v4.1-flash\" || e.effort !== \"enabled\" || e.context_window !== 300000) process.exit(1);
  ' \"$TEST_STATE/status.json\"
"

check "set-status 兼容 PowerShell 风格参数 (-ConvId/-WorkspaceDir/-ContextWindow)" bash -c "
  bash \"$RUNNER\" set-status -Status ready -WorkspaceDir \"$ROOT\" -ConvId conv-sh-ps -Project demo-mac -Session sid-mac-1 -SessionTitle \"Mac测试\" -Model glm-5.4 -Effort max -ContextWindow 1000000 >/dev/null
  node -e '
    const fs = require(\"node:fs\");
    const j = JSON.parse(fs.readFileSync(process.argv[1], \"utf8\"));
    const e = j.runs[\"conv-sh-ps\"];
    if (!e || e.project !== \"demo-mac\" || e.session_id !== \"sid-mac-1\" || e.model !== \"glm-5.4\" || e.effort !== \"max\" || e.context_window !== 1000000) process.exit(1);
  ' \"$TEST_STATE/status.json\"
"

check "antigravity-only 禁止 execute 并返回退出码 5" bash -c "
  bash \"$RUNNER\" set-status --status ready --workspace \"$ROOT\" --conv-id conv-sh-agy --model antigravity-only >/dev/null
  set +e
  bash \"$RUNNER\" execute \"$ROOT\" --conv-id conv-sh-agy --prompt noop >/dev/null 2>&1
  rc=\$?
  set -e
  [[ \$rc -eq 5 ]]
"

check "execute --image 缺图时 fail-closed 返回退出码 2" bash -c "
  set +e
  bash \"$RUNNER\" execute \"$ROOT\" --prompt noop --image /nonexistent-wb-img-999.png >/dev/null 2>&1
  rc=\$?
  set -e
  [[ \$rc -eq 2 ]]
"

check "execute --schema 缺文件/非法 JSON 时 fail-closed 返回退出码 2" bash -c "
  bad_sch=\"$TEST_STATE/bad.schema.json\"
  echo '{not-json' > \"\$bad_sch\"
  set +e
  bash \"$RUNNER\" execute \"$ROOT\" --prompt noop --schema /nonexistent-schema-999.json >/dev/null 2>&1
  rc1=\$?
  bash \"$RUNNER\" execute \"$ROOT\" --prompt noop --schema \"\$bad_sch\" >/dev/null 2>&1
  rc2=\$?
  set -e
  [[ \$rc1 -eq 2 && \$rc2 -eq 2 ]]
"

check "execute --worktree 在非 Git 目录 fail-closed 返回退出码 2" bash -c "
  non_git=\"$TEST_STATE/not-a-git-repo\"
  mkdir -p \"\$non_git\"
  set +e
  bash \"$RUNNER\" execute \"\$non_git\" --worktree --prompt noop >/dev/null 2>&1
  rc=\$?
  set -e
  [[ \$rc -eq 2 ]]
"

check "resume --last 在无本地会话时 fail-closed 返回退出码 2" bash -c "
  set +e
  bash \"$RUNNER\" resume \"$ROOT\" --last --prompt noop >/dev/null 2>&1
  rc=\$?
  set -e
  [[ \$rc -eq 2 ]]
"

check "show-session 读取历史并同步 status.json（支持 -ConvId 与 --conv-id）" bash -c "
  pdir=\"$TEST_WB/projects/demo-proj\"
  mkdir -p \"\$pdir\"
  cat > \"\$pdir/sid-sh-hist.jsonl\" <<'JEOF'
{\"type\":\"ai-title\",\"aiTitle\":\"Mac 历史会话\"}
{\"type\":\"message\",\"role\":\"user\",\"content\":[{\"type\":\"input_text\",\"text\":\"检查 macOS 兼容\"}]}
{\"type\":\"message\",\"role\":\"assistant\",\"content\":[{\"type\":\"output_text\",\"text\":\"已完成排查\"}]}
JEOF
  out=\"\$(bash \"$RUNNER\" show-session -Session sid-sh-hist -WorkspaceDir \"$ROOT\" -ConvId conv-show-1 -Model deepseek-v4.1-flash -Effort high -ContextWindow 1000000)\"
  echo \"\$out\" | grep -q 'Mac 历史会话'
  echo \"\$out\" | grep -q '已完成排查'
  node -e '
    const fs = require(\"node:fs\");
    const j = JSON.parse(fs.readFileSync(process.argv[1], \"utf8\"));
    const e = j.runs[\"conv-show-1\"];
    if (!e || e.session_id !== \"sid-sh-hist\" || e.session_title !== \"Mac 历史会话\" || e.model !== \"deepseek-v4.1-flash\" || e.context_window !== 1000000) process.exit(1);
  ' \"$TEST_STATE/status.json\"
"

check "cleanup 子命令正常运行" bash -c "bash \"$RUNNER\" cleanup | grep -q '清理完成'"

check "doctor 准确检测 CLI 存在与缺失（含模拟 macOS WorkBuddy.app 结构）" bash -c "
  # 1) 模拟 macOS WorkBuddy.app/Contents/Resources/app.asar.unpacked/cli 结构
  mock_app=\"$TEST_STATE/WorkBuddy.app/Contents\"
  mkdir -p \"\$mock_app/Resources/app.asar.unpacked/cli/bin\" \"\$mock_app/Resources/app.asar.unpacked/cli/dist\"
  printf '#!/usr/bin/env node\n' > \"\$mock_app/Resources/app.asar.unpacked/cli/bin/codebuddy\"
  printf '// CODEBUDDY_AUTH_FILE_PATH\n' > \"\$mock_app/Resources/app.asar.unpacked/cli/dist/codebuddy-lite-wb.mjs\"
  out_ok=\"\$(WORKBUDDY_HOME=\"\$mock_app\" WORKBUDDY_CLI_BIN=\"\" bash \"$RUNNER\" doctor 2>&1)\"
  echo \"\$out_ok\" | grep -q '\[OK  \] CLI 入口'
  echo \"\$out_ok\" | grep -q '5.13+ 独立持久化凭证支持已启用'
  echo \"\$out_ok\" | grep -q '结论: PASS'

  # 2) 无 CLI 时明确报错 FAIL（退出码 5），不再误报 PASS
  set +e
  out_miss=\"\$(WORKBUDDY_HOME=\"$TEST_STATE/no-app\" WORKBUDDY_CLI_BIN=\"$TEST_STATE/no-cli\" bash \"$RUNNER\" doctor 2>&1)\"
  rc_miss=\$?
  set -e
  if echo \"\$out_miss\" | grep -q '\[OK  \] CLI 入口'; then
    # 本机确实安装了 WorkBuddy.app（例如真机 macOS）时允许通过
    echo \"\$out_miss\" | grep -q '双端会话同步链接'
  else
    [[ \$rc_miss -eq 5 ]] && echo \"\$out_miss\" | grep -q '\[FAIL\]' && echo \"\$out_miss\" | grep -q '双端会话同步链接'
  fi
"

check "cleanup-worktree 跨目录脏区保护与 --force --delete-branch 清理" bash -c "
  rdir=\"$TEST_STATE/wt-repo\"
  wdir=\"$TEST_STATE/wt-child\"
  mkdir -p \"\$rdir\"
  git -C \"\$rdir\" init -q
  git -C \"\$rdir\" config user.email t@t.local
  git -C \"\$rdir\" config user.name t
  echo hi > \"\$rdir/a.txt\"
  git -C \"\$rdir\" add a.txt
  git -C \"\$rdir\" commit -q -m init
  git -C \"\$rdir\" worktree add -q -b wt-sh-branch \"\$wdir\"
  echo dirty > \"\$wdir/dirty.txt\"
  set +e
  bash \"$RUNNER\" cleanup-worktree \"\$wdir\" >/dev/null 2>&1
  rc1=\$?
  bash \"$RUNNER\" cleanup-worktree \"\$wdir\" --force --delete-branch >/dev/null 2>&1
  rc2=\$?
  set -e
  [[ \$rc1 -eq 2 && \$rc2 -eq 0 && ! -d \"\$wdir\" ]]
"

check "install.sh 实装 + POSIX 路径/参数/hooks.json 绝对 node 改写 + 干净卸载" bash -c "
  thome=\"$TEST_STATE/sh-home\"
  mkdir -p \"\$thome\"
  bash \"$INSTALLER\" --target-home \"\$thome\" >/dev/null
  dest=\"\$thome/.gemini/config/plugins/workbuddy-collaborator\"
  [[ -f \"\$dest/plugin.json\" ]]
  ! grep -q '<USER_HOME>' \"\$dest/skills/workbuddy/SKILL.md\"
  ! grep -q '<PS_EXE>' \"\$dest/skills/workbuddy/SKILL.md\"
  ! grep -q '<USER_HOME>' \"\$dest/rules/AGENTS.md\"
  ! grep -q '\\\\.gemini\\\\' \"\$dest/rules/AGENTS.md\"
  grep -q 'run-workbuddy.sh' \"\$dest/skills/workbuddy/SKILL.md\"
  grep -q -- '--conv-id' \"\$dest/skills/workbuddy/SKILL.md\"
  grep -q -- '--read-only' \"\$dest/skills/workbuddy/SKILL.md\"
  ! grep -q -- '-ConvId' \"\$dest/skills/workbuddy/SKILL.md\"
  ! grep -q -- '-WorkspaceDir' \"\$dest/skills/workbuddy/SKILL.md\"
  node -e 'JSON.parse(require(\"node:fs\").readFileSync(process.argv[1], \"utf8\"));' \"\$dest/hooks.json\"
  bash \"$INSTALLER\" --target-home \"\$thome\" --uninstall >/dev/null
  [[ ! -d \"\$dest\" ]]
"

echo ""
echo "bash-smoke: ${PASS} 通过, ${FAIL} 失败"
[[ "$FAIL" -eq 0 ]]
