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

resolve_node() {
  if [[ -n "${WORKBUDDY_NODE_BIN:-}" && -x "$WORKBUDDY_NODE_BIN" ]]; then echo "$WORKBUDDY_NODE_BIN"; return; fi
  if [[ -n "${CODEBUDDY_NODE_BIN:-}" && -x "$CODEBUDDY_NODE_BIN" ]]; then echo "$CODEBUDDY_NODE_BIN"; return; fi
  if command -v node >/dev/null 2>&1; then command -v node; return; fi
  for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [[ -x "$c" ]]; then echo "$c"; return; fi
  done
  local wb_node_root="$TARGET_HOME/.workbuddy/binaries/node/versions"
  if [[ -d "$wb_node_root" ]]; then
    local d
    for d in $(ls -1r "$wb_node_root" 2>/dev/null || true); do
      if [[ -x "$wb_node_root/$d/bin/node" ]]; then echo "$wb_node_root/$d/bin/node"; return; fi
      if [[ -x "$wb_node_root/$d/node" ]]; then echo "$wb_node_root/$d/node"; return; fi
    done
  fi
  local nvm_root="${NVM_DIR:-$TARGET_HOME/.nvm}/versions/node"
  if [[ -d "$nvm_root" ]]; then
    local d
    for d in $(ls -1r "$nvm_root" 2>/dev/null || true); do
      if [[ -x "$nvm_root/$d/bin/node" ]]; then echo "$nvm_root/$d/bin/node"; return; fi
    done
  fi
  echo ""
}

stop_sidecar() {
  local needle="$1/sidecars/workbuddy-console/server.mjs"
  if command -v pkill >/dev/null 2>&1; then
    pkill -f "$needle" 2>/dev/null || true
  fi
  # Antigravity 宿主以相对路径 server.mjs + register_loader.js 拉起 sidecar，
  # 需通过 sidecar.log 中最近监听端口反查 PID 并校验命令行后精准终止。
  local log_file="$TARGET_HOME/.gemini/antigravity/sidecar_data/workbuddy-collaborator/workbuddy-console/logs/sidecar.log"
  if [[ -f "$log_file" ]] && command -v lsof >/dev/null 2>&1; then
    local last_port
    last_port="$(tail -n 40 "$log_file" 2>/dev/null | sed -nE 's/.*listening on 127\.0\.0\.1:([0-9]+).*/\1/p' | tail -n 1 || true)"
    if [[ -n "$last_port" ]]; then
      local pid cmdline
      for pid in $(lsof -nP -iTCP:"$last_port" -sTCP:LISTEN -t 2>/dev/null || true); do
        cmdline="$(ps -p "$pid" -o command= 2>/dev/null || true)"
        if [[ "$cmdline" == *"register_loader.js"* && "$cmdline" == *"server.mjs"* ]]; then
          kill -TERM "$pid" 2>/dev/null || true
        fi
      done
    fi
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

NODE_BIN="$(resolve_node)"

if [[ "$DRY_RUN" -eq 1 ]]; then
  echo "[DRY-RUN] 源目录: $SRC_DIR"
  echo "[DRY-RUN] 目标目录: $DEST_DIR"
  echo "[DRY-RUN] Node 路径: ${NODE_BIN:-未检测到（需安装 Node.js 22+）}"
  echo "[DRY-RUN] 将替换 <USER_HOME> -> $TARGET_HOME，并适配 POSIX run-workbuddy.sh 路径与参数"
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

if [[ -n "$NODE_BIN" ]]; then
  "$NODE_BIN" -e '
const fs = require("node:fs");
const [stage, home, nodeBin, symlinkFlag] = process.argv.slice(1);
const flagMap = [
  ["-WorkspaceDir", "--workspace"],
  ["-ContextWindow", "--context-window"],
  ["-SessionTitle", "--session-title"],
  ["-NoQueueOnLock", "--no-queue-on-lock"],
  ["-DeleteBranch", "--delete-branch"],
  ["-Adversarial", "--adversarial"],
  ["-OutputFile", "--output"],
  ["-Structured", "--structured"],
  ["-Unassigned", "--unassigned"],
  ["-InputFile", "--input"],
  ["-ReadOnly", "--read-only"],
  ["-Worktree", "--worktree"],
  ["-Project", "--project"],
  ["-Session", "--session"],
  ["-ConvId", "--conv-id"],
  ["-Status", "--status"],
  ["-Effort", "--effort"],
  ["-Prompt", "--prompt"],
  ["-Schema", "--schema"],
  ["-Offset", "--offset"],
  ["-Model", "--model"],
  ["-Turns", "--turns"],
  ["-Image", "--image"],
  ["-Force", "--force"],
  ["-Limit", "--limit"],
  ["-Base", "--base"],
  ["-Last", "--last"],
  ["-All", "--all"],
];
for (const rel of ["skills/workbuddy/SKILL.md", "rules/AGENTS.md"]) {
  const fp = stage + "/" + rel;
  if (!fs.existsSync(fp)) continue;
  // --symlink 模式下不反向修改源仓里的 SKILL.md
  if (symlinkFlag === "1" && fs.lstatSync(fp).isSymbolicLink()) continue;
  let c = fs.readFileSync(fp, "utf8");
  c = c.split("<USER_HOME>").join(home);
  c = c.replace(/<PS_EXE>\s+-NoProfile\s+-ExecutionPolicy\s+Bypass\s+-File\s+"([^"]+)\\run-workbuddy\.ps1"/g, (_m, p) => `bash "${p.replace(/\\/g, "/")}/run-workbuddy.sh"`);
  // 将 <USER_HOME>\.gemini\... 残留反斜杠转为 POSIX 斜杠
  const escHome = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  c = c.replace(new RegExp(escHome + "\\\\\\.gemini\\\\[^\\s`\"\\x27)]+", "g"), (m) => m.replace(/\\/g, "/"));
  c = c.split("<PS_EXE>").join("bash");
  c = c.replace(/run-workbuddy\.ps1/g, "run-workbuddy.sh");
  if (rel === "skills/workbuddy/SKILL.md") {
    for (const [psFlag, shFlag] of flagMap) {
      const re = new RegExp(`(?<=^|[\\s\`\\(\\[])` + psFlag.replace("-", "\\-") + `(?=[\\s\`\\)\\],;:]|$)`, "g");
      c = c.replace(re, shFlag);
    }
  }
  fs.writeFileSync(fp, c, "utf8");
}
// macOS GUI 进程（Dock 启动的 Antigravity）PATH 常不含 Homebrew / nvm，将 hooks.json 中的裸 node 固化为绝对路径
const hooksFp = stage + "/hooks.json";
if (symlinkFlag !== "1" && nodeBin && !/\s/.test(nodeBin) && fs.existsSync(hooksFp)) {
  try {
    let hc = fs.readFileSync(hooksFp, "utf8");
    const nextHc = hc.replace(/"node skills\/workbuddy\/scripts\/telemetry-hook\.mjs"/g, JSON.stringify(nodeBin + " skills/workbuddy/scripts/telemetry-hook.mjs"));
    if (nextHc !== hc) fs.writeFileSync(hooksFp, nextHc, "utf8");
  } catch {}
}
' "$STAGE_DIR" "$TARGET_HOME" "$NODE_BIN" "$SYMLINK"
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
  j_out="$("$NODE_BIN" "$GW_PATH" ensure-junction 2>/dev/null || true)"
  if [[ -n "$j_out" ]]; then
    "$NODE_BIN" -e 'try{const j=JSON.parse(process.argv[1]);if(j.ok)console.log(`==> projects 双向共享联接: ${j.status} (${j.linkPath} -> ${j.target})`);}catch{}' "$j_out" || true
  fi
  c_out="$("$NODE_BIN" "$GW_PATH" cleanup 2>/dev/null || true)"
  if [[ -n "$c_out" ]]; then
    "$NODE_BIN" -e 'try{const c=JSON.parse(process.argv[1]);if(c.ok)console.log(`==> 运行时缓存清理: 死网关 ${c.prunedGateways} 个，过期文件 ${c.removedFiles} 个`);}catch{}' "$c_out" || true
  fi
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
