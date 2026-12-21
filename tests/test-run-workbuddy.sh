#!/usr/bin/env bash
# antigravity-workbuddy 跨平台 Bash 执行器与安装器回归测试
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
RUNNER="$ROOT/plugin/skills/workbuddy/scripts/run-workbuddy.sh"
INSTALLER="$ROOT/install.sh"

TMP_BASE="${TMPDIR:-/tmp}"
TEST_STATE="$(mktemp -d "${TMP_BASE%/}/wb-sh-test.XXXXXX")"
cleanup() { rm -rf "$TEST_STATE" 2>/dev/null || true; }
trap cleanup EXIT
export WORKBUDDY_STATE_DIR="$TEST_STATE"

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
check "set-status 写入 schema_version=2 与 context_window" bash -c "
  bash \"$RUNNER\" set-status --status ready --workspace \"$ROOT\" --conv-id conv-sh-1 --model deepseek-v4.1-flash --effort enabled --context-window 300000 >/dev/null
  node -e '
    const fs = require(\"node:fs\");
    const j = JSON.parse(fs.readFileSync(process.argv[1], \"utf8\"));
    if (j.schema_version !== 2) process.exit(1);
    const e = j.runs[\"conv-sh-1\"];
    if (!e || e.model !== \"deepseek-v4.1-flash\" || e.effort !== \"enabled\" || e.context_window !== 300000) process.exit(1);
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
check "cleanup 子命令正常运行" bash -c "bash \"$RUNNER\" cleanup | grep -q '清理完成'"
check "doctor 子命令正常执行" bash -c "
  set +e
  out=\"\$(bash \"$RUNNER\" doctor 2>&1)\"
  rc=\$?
  set -e
  echo \"\$out\" | grep -q 'antigravity-workbuddy doctor' || exit 1
  if echo \"\$out\" | grep -q '\[OK  \] CLI 入口'; then
    [[ \$rc -eq 0 ]] && echo \"\$out\" | grep -q '结论: PASS'
  else
    echo \"\$out\" | grep -q '双端会话同步链接'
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
check "install.sh 实装 + POSIX 占位符替换 + 干净卸载" bash -c "
  thome=\"$TEST_STATE/sh-home\"
  mkdir -p \"\$thome\"
  bash \"$INSTALLER\" --target-home \"\$thome\" >/dev/null
  dest=\"\$thome/.gemini/config/plugins/workbuddy-collaborator\"
  [[ -f \"\$dest/plugin.json\" ]]
  ! grep -q '<USER_HOME>' \"\$dest/skills/workbuddy/SKILL.md\"
  ! grep -q '<PS_EXE>' \"\$dest/skills/workbuddy/SKILL.md\"
  grep -q 'run-workbuddy.sh' \"\$dest/skills/workbuddy/SKILL.md\"
  bash \"$INSTALLER\" --target-home \"\$thome\" --uninstall >/dev/null
  [[ ! -d \"\$dest\" ]]
"

echo ""
echo "bash-smoke: ${PASS} 通过, ${FAIL} 失败"
[[ "$FAIL" -eq 0 ]]
