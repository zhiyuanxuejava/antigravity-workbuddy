#!/usr/bin/env bash
# antigravity-workbuddy 安装器（macOS / Linux / Git Bash）
#
# 用法：
#   ./install.sh [--dry-run] [--uninstall] [--symlink] [--target-home <dir>]
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SRC_DIR="$SCRIPT_DIR/plugin"
if [[ ! -d "$SRC_DIR" ]]; then
  if [[ -f "$SCRIPT_DIR/plugin.json" ]]; then SRC_DIR="$SCRIPT_DIR"
  else echo "ERROR: 找不到 plugin 目录: $SRC_DIR" >&2; exit 1; fi
fi

TARGET_HOME="${HOME}"
DRY_RUN=0
UNINSTALL=0
SYMLINK=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target-home) TARGET_HOME="$2"; shift 2 ;;
    --dry-run) DRY_RUN=1; shift ;;
    --uninstall) UNINSTALL=1; shift ;;
    --symlink) SYMLINK=1; shift ;;
    -h|--help)
      echo "Usage: $0 [--dry-run] [--uninstall] [--symlink] [--target-home <dir>]"
      exit 0
      ;;
    *) echo "ERROR: 未知参数: $1" >&2; exit 2 ;;
  esac
done

DEST_DIR="$TARGET_HOME/.gemini/config/plugins/workbuddy-collaborator"

stop_sidecar() {
  local needle="$1/sidecars/workbuddy-console/server.mjs"
  if command -v pkill >/dev/null 2>&1; then
    pkill -f "$needle" 2>/dev/null || true
  fi
}

if [[ "$UNINSTALL" -eq 1 ]]; then
  if [[ "$DRY_RUN" -eq 1 ]]; then
    echo "[DRY-RUN] 将停止 sidecar 并删除: $DEST_DIR"
    exit 0
  fi
  stop_sidecar "$DEST_DIR"
  if [[ -d "$DEST_DIR" ]]; then
    rm -rf "$DEST_DIR"
    echo "==> 已卸载: $DEST_DIR"
  else
    echo "==> 未安装（目录不存在）: $DEST_DIR"
  fi
  exit 0
fi

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[DRY-RUN] 源目录: $SRC_DIR"
  echo "[DRY-RUN] 目标目录: $DEST_DIR"
  echo "[DRY-RUN] 将替换 <USER_HOME> -> $TARGET_HOME，并适配 POSIX run-workbuddy.sh 路径"
  echo "[DRY-RUN] 将执行 ensure-junction、cleanup 与 sync-options"
  exit 0
fi

TMP_BASE="${TMPDIR:-/tmp}"
STAGE_DIR="$(mktemp -d "${TMP_BASE%/}/wb-stage.XXXXXX")"
cleanup_stage() { rm -rf "$STAGE_DIR" 2>/dev/null || true; }
trap cleanup_stage EXIT

cp -R "$SRC_DIR/." "$STAGE_DIR/"
rm -f "$STAGE_DIR/install.ps1" "$STAGE_DIR/install.sh"

if [[ "$SYMLINK" -eq 1 ]]; then
  for rel in \
    "plugin.json" "hooks.json" \
    "sidecars/workbuddy-console/server.mjs" "sidecars/workbuddy-console/index.html" \
    "skills/workbuddy/SKILL.md" \
    "skills/workbuddy/resources/models.json" \
    "skills/workbuddy/scripts/run-workbuddy.sh" \
    "skills/workbuddy/scripts/run-workbuddy.ps1" \
    "skills/workbuddy/scripts/wb-gateway.mjs" \
    "skills/workbuddy/scripts/telemetry-hook.mjs"; do
    if [[ -f "$SRC_DIR/$rel" ]]; then
      rm -f "$STAGE_DIR/$rel"
      ln -s "$SRC_DIR/$rel" "$STAGE_DIR/$rel"
    fi
  done
  echo "    Mode: --symlink（开发用，脚本与 UI 实时生效）"
fi

NODE_BIN="$(command -v node 2>/dev/null || true)"
if [[ -n "$NODE_BIN" ]]; then
  "$NODE_BIN" -e '
const fs = require("node:fs");
const [stage, home] = process.argv.slice(1);
for (const rel of ["skills/workbuddy/SKILL.md", "rules/AGENTS.md"]) {
  const fp = stage + "/" + rel;
  if (!fs.existsSync(fp)) continue;
  let c = fs.readFileSync(fp, "utf8");
  c = c.split("<USER_HOME>").join(home);
  c = c.replace(/<PS_EXE>\s+-NoProfile\s+-ExecutionPolicy\s+Bypass\s+-File\s+"([^"]+)\\run-workbuddy\.ps1"/g, (_m, p) => `bash "${p.replace(/\\/g, "/")}/run-workbuddy.sh"`);
  c = c.split("<PS_EXE>").join("bash");
  c = c.replace(/run-workbuddy\.ps1/g, "run-workbuddy.sh");
  fs.writeFileSync(fp, c, "utf8");
}
' "$STAGE_DIR" "$TARGET_HOME"
fi

chmod +x \
  "$STAGE_DIR/skills/workbuddy/scripts/run-workbuddy.sh" \
  "$STAGE_DIR/skills/workbuddy/scripts/wb-gateway.mjs" \
  "$STAGE_DIR/skills/workbuddy/scripts/telemetry-hook.mjs" \
  "$STAGE_DIR/sidecars/workbuddy-console/server.mjs" 2>/dev/null || true

stop_sidecar "$DEST_DIR"
mkdir -p "$DEST_DIR"
cp -R "$STAGE_DIR/." "$DEST_DIR/"
echo "==> 插件已安装: $DEST_DIR"

GW_PATH="$DEST_DIR/skills/workbuddy/scripts/wb-gateway.mjs"
RUNNER_SH="$DEST_DIR/skills/workbuddy/scripts/run-workbuddy.sh"
if [[ -n "$NODE_BIN" && -f "$GW_PATH" ]]; then
  "$NODE_BIN" "$GW_PATH" ensure-junction >/dev/null 2>&1 || true
  "$NODE_BIN" "$GW_PATH" cleanup >/dev/null 2>&1 || true
fi
if [[ -f "$RUNNER_SH" ]]; then
  bash "$RUNNER_SH" sync-options >/dev/null 2>&1 || true
fi

cat <<EOF

下一步：
  1. 在 Antigravity 中重新加载窗口（或重启）以让右侧控制台加载新版本
  2. 输入 /workbuddy 打开右侧控制台
  3. 首次使用点击控制台内「一键获取登录链接」或执行 /workbuddy 登录
     （WorkBuddy 5.13+ 支持独立隔离持久化凭证，登录一次即持久有效）
  4. 一键体检: bash "$RUNNER_SH" doctor
  5. 清理缓存: bash "$RUNNER_SH" cleanup
  6. 干净卸载: ./install.sh --uninstall
EOF
