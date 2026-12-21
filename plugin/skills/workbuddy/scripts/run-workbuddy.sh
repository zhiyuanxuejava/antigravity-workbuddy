#!/usr/bin/env bash
# antigravity-workbuddy 本地执行器（macOS / Linux / Git Bash 全功能对等版）
#
# 子命令：doctor / login / list-options / sync-options / list-projects / list-sessions /
#         show-session / set-status / execute / review / resume / fork /
#         init-shared / cleanup-worktree / cleanup
# 兼容 Bash 3.2（macOS 系统默认 Bash），同时接受 POSIX (--kebab-case) 与 PowerShell (-PascalCase) 参数。
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
SKILL_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
PLUGIN_DIR="$(cd "$SKILL_DIR/../.." && pwd)"
GW_SCRIPT="$SCRIPT_DIR/wb-gateway.mjs"

WB_CONFIG_DIR="${WORKBUDDY_CONFIG_DIR:-$HOME/.workbuddy}"
STATE_ROOT="${WORKBUDDY_STATE_DIR:-$WB_CONFIG_DIR/antigravity-workbuddy}"
STATUS_FILE="$STATE_ROOT/status.json"
mkdir -p "$STATE_ROOT"

resolve_node() {
  if [[ -n "${WORKBUDDY_NODE_BIN:-}" && -x "$WORKBUDDY_NODE_BIN" ]]; then echo "$WORKBUDDY_NODE_BIN"; return; fi
  if [[ -n "${CODEBUDDY_NODE_BIN:-}" && -x "$CODEBUDDY_NODE_BIN" ]]; then echo "$CODEBUDDY_NODE_BIN"; return; fi
  if command -v node >/dev/null 2>&1; then command -v node; return; fi
  for c in /opt/homebrew/bin/node /usr/local/bin/node /usr/bin/node; do
    if [[ -x "$c" ]]; then echo "$c"; return; fi
  done
  local wb_node_root="$WB_CONFIG_DIR/binaries/node/versions"
  if [[ -d "$wb_node_root" ]]; then
    local d
    for d in $(ls -1r "$wb_node_root" 2>/dev/null || true); do
      if [[ -x "$wb_node_root/$d/bin/node" ]]; then echo "$wb_node_root/$d/bin/node"; return; fi
      if [[ -x "$wb_node_root/$d/node" ]]; then echo "$wb_node_root/$d/node"; return; fi
    done
  fi
  local nvm_root="${NVM_DIR:-$HOME/.nvm}/versions/node"
  if [[ -d "$nvm_root" ]]; then
    local d
    for d in $(ls -1r "$nvm_root" 2>/dev/null || true); do
      if [[ -x "$nvm_root/$d/bin/node" ]]; then echo "$nvm_root/$d/bin/node"; return; fi
    done
  fi
  echo ""
}

NODE_BIN="$(resolve_node)"
if [[ -z "$NODE_BIN" ]]; then
  echo "ERROR: NODE_NOT_FOUND: 未找到可用的 node（macOS 可通过 brew install node 安装 Node.js 22+）。" >&2
  exit 5
fi

MODE="${1:-}"
if [[ -z "$MODE" ]]; then
  echo "Usage: run-workbuddy.sh <mode> [workspace] [input_file] [output_file] [options]" >&2
  exit 2
fi
shift || true

WORKSPACE=""
INPUT_FILE=""
OUTPUT_FILE=""
SESSION=""
MODEL=""
EFFORT=""
CONTEXT_WINDOW=""
STATUS_VAL="ready"
PROJECT=""
SESSION_TITLE=""
RUN_ID=""
CONV_ID=""
PROMPT=""
BASE_REF=""
SCHEMA=""
TURNS=8
LIMIT=12
OFFSET=0
TIMEOUT_SECONDS=1800
LOGIN_WAIT_SECONDS=120
ALL_FLAG=0
UNASSIGNED_FLAG=0
LAST_FLAG=0
STRUCTURED_FLAG=0
WORKTREE_FLAG=0
ADVERSARIAL_FLAG=0
DELETE_BRANCH_FLAG=0
FORCE_FLAG=0
NO_QUEUE_FLAG=0
READ_ONLY_FLAG=0
EPHEMERAL_GW_FLAG=0
PROBE_FLAG=0
VERBOSE_FLAG=0
BOUND_KEYS=""
IMAGES=()

require_arg_value() {
  if [[ "$2" -lt 2 ]]; then
    echo "ERROR: 参数缺少值: $1" >&2
    exit 2
  fi
}

POS_IDX=0
while [[ $# -gt 0 ]]; do
  arg_lc="$(printf -- '%s' "$1" | tr '[:upper:]' '[:lower:]')"
  case "$arg_lc" in
    --workspace|-w|-workspacedir|-workspace) require_arg_value "$1" "$#"; WORKSPACE="$2"; BOUND_KEYS="$BOUND_KEYS workspace"; shift 2 ;;
    --input|-i|-inputfile|-input) require_arg_value "$1" "$#"; INPUT_FILE="$2"; shift 2 ;;
    --output|-o|-outputfile|-output) require_arg_value "$1" "$#"; OUTPUT_FILE="$2"; shift 2 ;;
    --session|-s|-session) require_arg_value "$1" "$#"; SESSION="$2"; BOUND_KEYS="$BOUND_KEYS session"; shift 2 ;;
    --model|-m|-model) require_arg_value "$1" "$#"; MODEL="$2"; BOUND_KEYS="$BOUND_KEYS model"; shift 2 ;;
    --effort|-e|-effort) require_arg_value "$1" "$#"; EFFORT="$2"; BOUND_KEYS="$BOUND_KEYS effort"; shift 2 ;;
    --context-window|-contextwindow) require_arg_value "$1" "$#"; CONTEXT_WINDOW="$2"; BOUND_KEYS="$BOUND_KEYS context_window"; shift 2 ;;
    --status|-status) require_arg_value "$1" "$#"; STATUS_VAL="$2"; shift 2 ;;
    --project|-project) require_arg_value "$1" "$#"; PROJECT="$2"; BOUND_KEYS="$BOUND_KEYS project"; shift 2 ;;
    --session-title|-sessiontitle) require_arg_value "$1" "$#"; SESSION_TITLE="$2"; BOUND_KEYS="$BOUND_KEYS session_title"; shift 2 ;;
    --run-id|-runid) require_arg_value "$1" "$#"; RUN_ID="$2"; shift 2 ;;
    --conv-id|-convid) require_arg_value "$1" "$#"; CONV_ID="$2"; shift 2 ;;
    --prompt|-p|-prompt) require_arg_value "$1" "$#"; PROMPT="$2"; shift 2 ;;
    --base|-base) require_arg_value "$1" "$#"; BASE_REF="$2"; shift 2 ;;
    --image|-image) require_arg_value "$1" "$#"; IMAGES+=("$2"); shift 2 ;;
    --schema|-schema) require_arg_value "$1" "$#"; SCHEMA="$2"; shift 2 ;;
    --turns|-turns) require_arg_value "$1" "$#"; TURNS="$2"; shift 2 ;;
    --limit|-limit) require_arg_value "$1" "$#"; LIMIT="$2"; shift 2 ;;
    --offset|-offset) require_arg_value "$1" "$#"; OFFSET="$2"; shift 2 ;;
    --timeout|-timeoutseconds|-timeout) require_arg_value "$1" "$#"; TIMEOUT_SECONDS="$2"; shift 2 ;;
    --login-wait|-loginwaitseconds|-loginwait) require_arg_value "$1" "$#"; LOGIN_WAIT_SECONDS="$2"; shift 2 ;;
    --all|-all) ALL_FLAG=1; shift ;;
    --unassigned|-unassigned) UNASSIGNED_FLAG=1; shift ;;
    --last|-last) LAST_FLAG=1; shift ;;
    --structured|-structured) STRUCTURED_FLAG=1; shift ;;
    --worktree|-worktree) WORKTREE_FLAG=1; shift ;;
    --adversarial|-adversarial) ADVERSARIAL_FLAG=1; shift ;;
    --delete-branch|-deletebranch) DELETE_BRANCH_FLAG=1; shift ;;
    --force|-force) FORCE_FLAG=1; shift ;;
    --no-queue-on-lock|-noqueueonlock) NO_QUEUE_FLAG=1; shift ;;
    --read-only|-readonly) READ_ONLY_FLAG=1; shift ;;
    --ephemeral-gateway|-ephemeralgateway) EPHEMERAL_GW_FLAG=1; shift ;;
    --probe|-probe) PROBE_FLAG=1; shift ;;
    --verbose|-verbose) VERBOSE_FLAG=1; shift ;;
    -*)
      echo "ERROR: 未知参数: $1" >&2
      exit 2
      ;;
    *)
      if [[ $POS_IDX -eq 0 ]]; then WORKSPACE="$1"; BOUND_KEYS="$BOUND_KEYS workspace"
      elif [[ $POS_IDX -eq 1 ]]; then INPUT_FILE="$1"
      elif [[ $POS_IDX -eq 2 ]]; then OUTPUT_FILE="$1"
      fi
      POS_IDX=$((POS_IDX + 1))
      shift
      ;;
  esac
done

case "$MODE" in
  doctor|login|list-options|sync-options|list-projects|list-sessions|show-session|set-status|execute|review|resume|fork|init-shared|cleanup-worktree|cleanup) ;;
  *)
    echo "ERROR: 非法子命令: $MODE" >&2
    exit 2
    ;;
esac

# 统一使用 Node 原子操作 status.json（与 server.mjs / run-workbuddy.ps1 共享同一把 status.json.write.lock）
mutate_status() {
  local fields_json="$1"
  local target_key="${CONV_ID:-${RUN_ID:-${WORKSPACE%/}}}"
  target_key="${target_key:-__default__}"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const statusFile = process.argv[1];
    const key = process.argv[2];
    const fields = JSON.parse(process.argv[3]);
    const lockPath = statusFile + ".write.lock";
    fs.mkdirSync(path.dirname(statusFile), { recursive: true });
    let fd = null;
    const sab = new Int32Array(new SharedArrayBuffer(4));
    const deadline = Date.now() + Number(process.env.WORKBUDDY_STATUS_LOCK_TIMEOUT_MS || 3000);
    while (Date.now() < deadline) {
      try {
        fd = fs.openSync(lockPath, "wx");
        fs.writeSync(fd, process.pid + "\n");
        break;
      } catch (e) {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 15000) { fs.unlinkSync(lockPath); continue; }
        } catch {}
        try { Atomics.wait(sab, 0, 0, 25); } catch {}
      }
    }
    if (fd === null) { console.error("ERROR: STATUS_LOCK_TIMEOUT"); process.exit(1); }
    try {
      let store = { schema_version: 2, active_key: "", updated_at: 0, runs: {} };
      try {
        const raw = JSON.parse(fs.readFileSync(statusFile, "utf8"));
        if (raw && raw.schema_version === 2 && raw.runs) store = raw;
      } catch {}
      const entry = Object.assign({
        status: "ready", mode: "locked", workspace: "", ws_key: "", project: "", project_name: "",
        session: "", session_id: "", session_title: "", model: "", effort: "", context_window: "",
        run_id: key, conv_id: key, binding_id: "", events_file: "", runner_pid: null,
        started_at: 0, updated_at: 0, finished_at: 0, duration_s: 0, exit_code: 0,
        usage: "", credit: 0, config_warnings: "", git_status: "", git_diff_stat: "",
        summary_preview: "", auth_required: false
      }, store.runs[key] || {}, fields);
      if (entry.workspace && !entry.ws_key) entry.ws_key = String(entry.workspace).replace(/[\\/]+$/, "");
      if (entry.project && !entry.project_name) entry.project_name = entry.project;
      if (entry.session && !entry.session_id) entry.session_id = entry.session;
      if (entry.session_id && !entry.session) entry.session = entry.session_id;
      const now = Math.floor(Date.now() / 1000);
      entry.updated_at = now;
      store.runs[key] = entry;
      store.active_key = key;
      store.updated_at = now;
      const keys = Object.keys(store.runs);
      if (keys.length > 64) {
        keys.sort((a, b) => {
          const ra = store.runs[a].status === "running" ? 1 : 0;
          const rb = store.runs[b].status === "running" ? 1 : 0;
          if (ra !== rb) return rb - ra;
          const ca = (a.startsWith("conv-") && store.runs[a].status !== "exited") ? 1 : 0;
          const cb = (b.startsWith("conv-") && store.runs[b].status !== "exited") ? 1 : 0;
          if (ca !== cb) return cb - ca;
          return (store.runs[b].updated_at || 0) - (store.runs[a].updated_at || 0);
        });
        const keep = {};
        for (const k of keys.slice(0, 64)) keep[k] = store.runs[k];
        store.runs = keep;
      }
      const tmp = statusFile + ".tmp." + process.pid + "." + Date.now();
      fs.writeFileSync(tmp, JSON.stringify(store, null, 2), "utf8");
      fs.renameSync(tmp, statusFile);
    } finally {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }
  ' "$STATUS_FILE" "$target_key" "$fields_json"
}

read_bound_field() {
  local field="$1"
  local target_key="${CONV_ID:-${RUN_ID:-${WORKSPACE%/}}}"
  target_key="${target_key:-__default__}"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    try {
      const s = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
      const e = s && s.runs && s.runs[process.argv[2]];
      const v = e ? e[process.argv[3]] : "";
      process.stdout.write(v == null ? "" : String(v));
    } catch {}
  ' "$STATUS_FILE" "$target_key" "$field"
}

select_free_port() {
  "$NODE_BIN" -e '
    const net = require("node:net");
    (async () => {
      for (let p = 19180; p < 19240; p++) {
        const ok = await new Promise((res) => {
          const s = net.createServer();
          s.once("error", () => res(false));
          s.once("listening", () => { s.close(() => res(true)); });
          s.listen(p, "127.0.0.1");
        });
        if (ok) { process.stdout.write(String(p)); return; }
      }
      process.stdout.write("0");
    })();
  '
}

start_gateway_json() {
  local ws="$1" perm="$2" model="$3" effort="$4"
  # 优先复用同工作区存活网关
  local reused
  reused=$("$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const cp = require("node:child_process");
    const cacheFile = path.join(process.argv[1], "gateways.json");
    const gwScript = process.argv[2];
    const norm = (p) => {
      let r = path.resolve(String(p || ""));
      try { if (fs.existsSync(r)) r = fs.realpathSync(r); } catch {}
      return process.platform === "linux" ? r : r.toLowerCase();
    };
    const target = norm(process.argv[3]);
    try {
      const all = JSON.parse(fs.readFileSync(cacheFile, "utf8")) || {};
      for (const e of Object.values(all)) {
        if (!e || !e.password || !e.cwd) continue;
        if (norm(e.cwd) !== target) continue;
        const r = cp.spawnSync(process.execPath, [gwScript, "health", "--port", String(e.port), "--password", String(e.password)], { encoding: "utf8" });
        if (r.status === 0) {
          process.stdout.write(JSON.stringify({ ok: true, reused: true, port: e.port, password: e.password, pid: e.pid || 0 }));
          process.exit(0);
        }
      }
    } catch {}
  ' "$STATE_ROOT" "$GW_SCRIPT" "$ws")
  if [[ -n "$reused" ]]; then
    echo "$reused"
    return 0
  fi
  local port
  port="$(select_free_port)"
  if [[ "$port" == "0" ]]; then
    echo '{"ok":false,"error":"NO_FREE_PORT"}'
    return 1
  fi
  local args=("start" "--cwd" "$ws" "--port" "$port" "--permission-mode" "$perm" "--timeout-ms" "60000")
  [[ -n "$model" ]] && args+=("--model" "$model")
  [[ -n "$effort" ]] && args+=("--effort" "$effort")
  "$NODE_BIN" "$GW_SCRIPT" "${args[@]}"
}

# 从本地项目目录读取指定会话摘要（JSON：{ found, path, title, total, markdown }）
read_session_summary_json() {
  local sid="$1" turns="$2"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const wbDir = process.argv[1], stateRoot = process.argv[2], sid = process.argv[3], turns = Number(process.argv[4] || 8);
    let found = "";
    for (const root of [path.join(wbDir, "projects"), path.join(stateRoot, "cbhome", "projects")]) {
      if (!fs.existsSync(root)) continue;
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const cand = path.join(root, d.name, sid + ".jsonl");
        if (fs.existsSync(cand)) { found = cand; break; }
      }
      if (found) break;
    }
    if (!found) { process.stdout.write(JSON.stringify({ found: false })); process.exit(0); }
    const lines = fs.readFileSync(found, "utf8").split(/\r?\n/);
    let title = "";
    const items = [];
    for (const l of lines) {
      if (!l.startsWith("{")) continue;
      try {
        const o = JSON.parse(l);
        if (o.type === "ai-title" && o.aiTitle) title = String(o.aiTitle).trim();
        if (o.type === "message") {
          const role = o.role || (o.message && o.message.role) || "";
          const blocks = Array.isArray(o.content) ? o.content : ((o.message && o.message.content) || []);
          const txt = blocks.map(b => typeof b === "string" ? b : (b && b.text ? b.text : "")).join("\n").trim();
          if (txt) items.push({ role, text: txt });
        }
      } catch {}
    }
    const mdLines = [
      "# WorkBuddy 会话摘要",
      "",
      "- 会话 ID: " + sid,
      "- 标题: " + (title || "(未命名)"),
      "- 文件: " + found,
      "- 历史回合总数: " + items.length,
      "",
    ];
    for (const t of items.slice(-turns)) {
      const s = t.text.length > 600 ? (t.text.slice(0, 600) + " ...(截断)") : t.text;
      mdLines.push(`**${t.role}**: ${s}`, "");
    }
    process.stdout.write(JSON.stringify({ found: true, path: found, title, total: items.length, markdown: mdLines.join("\n") }));
  ' "$WB_CONFIG_DIR" "$STATE_ROOT" "$sid" "$turns"
}

find_latest_session_id() {
  local ws="$1" all_flag="$2"
  "$NODE_BIN" -e '
    const fs = require("node:fs");
    const path = require("node:path");
    const cp = require("node:child_process");
    const wbDir = process.argv[1], stateRoot = process.argv[2], gwScript = process.argv[3];
    const ws = process.argv[4], allFlag = process.argv[5] === "1";
    const norm = (p) => {
      let r = path.resolve(String(p || ""));
      try { if (fs.existsSync(r)) r = fs.realpathSync(r); } catch {}
      return process.platform === "linux" ? r : r.toLowerCase();
    };
    const exOut = cp.spawnSync(process.execPath, [gwScript, "excluded-sessions"], { encoding: "utf8" });
    let excl = new Set();
    try { excl = new Set((JSON.parse(exOut.stdout || "{}").excluded) || []); } catch {}
    const files = [];
    const seen = new Set();
    for (const root of [path.join(wbDir, "projects"), path.join(stateRoot, "cbhome", "projects")]) {
      if (!fs.existsSync(root)) continue;
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const dir = path.join(root, d.name);
        for (const f of fs.readdirSync(dir)) {
          if (!f.endsWith(".jsonl")) continue;
          const sid = f.slice(0, -6);
          if (seen.has(sid) || excl.has(sid)) continue;
          seen.add(sid);
          const full = path.join(dir, f);
          try { files.push({ sid, full, mtime: fs.statSync(full).mtimeMs }); } catch {}
        }
      }
    }
    files.sort((a, b) => b.mtime - a.mtime);
    const target = (!allFlag && ws) ? norm(ws) : "";
    let match = "";
    if (target) {
      for (const f of files) {
        try {
          const head = fs.readFileSync(f.full, "utf8").slice(0, 65536);
          const mCwd = head.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
          const cwd = mCwd ? mCwd[1].replace(/\\\\/g, "\\") : "";
          if (cwd && norm(cwd) === target) { match = f.sid; break; }
        } catch {}
      }
    }
    if (!match && files.length > 0) match = files[0].sid;
    process.stdout.write(match);
  ' "$WB_CONFIG_DIR" "$STATE_ROOT" "$GW_SCRIPT" "$ws" "$all_flag"
}

case "$MODE" in
  doctor)
    echo "== antigravity-workbuddy doctor (sh) =="
    echo ""
    FAIL_COUNT=0
    WARN_COUNT=0
    OK_COUNT=0
    doc_ok()   { OK_COUNT=$((OK_COUNT + 1)); echo "[OK  ] $1"; }
    doc_warn() { WARN_COUNT=$((WARN_COUNT + 1)); echo "[WARN] $1"; }
    doc_fail() { FAIL_COUNT=$((FAIL_COUNT + 1)); echo "[FAIL] $1"; }

    NODE_VER="$("$NODE_BIN" --version 2>/dev/null || echo "")"
    NODE_OK="$("$NODE_BIN" -e 'const [ma,mi]=process.versions.node.split(".").map(Number); process.stdout.write((ma>22||(ma===22&&mi>=5))?"1":"0");')"
    if [[ "$NODE_OK" == "1" ]]; then
      doc_ok "node $NODE_VER  $NODE_BIN"
    else
      doc_warn "node $NODE_VER  $NODE_BIN（推荐 Node.js 22.5+ 以原生支持 node:sqlite）"
    fi

    auth_json="$("$NODE_BIN" "$GW_SCRIPT" auth-status 2>/dev/null || echo '{"ok":false}')"
    junc_json="$("$NODE_BIN" "$GW_SCRIPT" ensure-junction 2>/dev/null || echo '{"ok":false}')"

    cli_exists="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(a.cliExists?"1":"0");}catch{process.stdout.write("0");}' "$auth_json")"
    cli_path="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(String(a.cliPath||""));}catch{}' "$auth_json")"
    has_lite="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(a.hasLiteBundle?"1":"0");}catch{process.stdout.write("0");}' "$auth_json")"
    has_headless="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(a.hasHeadlessBundle?"1":"0");}catch{process.stdout.write("0");}' "$auth_json")"

    if [[ "$cli_exists" == "1" ]]; then
      doc_ok "CLI 入口 $cli_path"
      if [[ "$has_lite" == "1" ]]; then doc_ok "bundle: codebuddy-lite-wb.mjs（桌面版标准 bundle）"; fi
      if [[ "$has_headless" == "1" ]]; then
        doc_ok "bundle: codebuddy-headless.js 存在"
      else
        doc_warn "无 headless bundle：-p 通道不可用，本插件固定走 --serve ACP 网关"
      fi
    else
      doc_fail "未找到 WorkBuddy / codebuddy CLI 入口（请安装 WorkBuddy.app 或设置 WORKBUDDY_CLI_BIN / WORKBUDDY_HOME）"
    fi

    gw_cnt="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(String(a.liveGatewayCount||0));}catch{process.stdout.write("0");}' "$auth_json")"
    can_persist="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(a.canPersist?"1":"0");}catch{process.stdout.write("0");}' "$auth_json")"
    auth_file="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(String(a.authFile||""));}catch{}' "$auth_json")"
    logged_in="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(a.loggedIn?"1":"0");}catch{process.stdout.write("0");}' "$auth_json")"
    auth_acc="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(String(a.account||""));}catch{}' "$auth_json")"
    auth_reason="$("$NODE_BIN" -e 'try{const a=JSON.parse(process.argv[1]);process.stdout.write(String(a.authFileReason||"missing"));}catch{process.stdout.write("missing");}' "$auth_json")"

    if [[ "$gw_cnt" -gt 0 ]]; then
      doc_ok "常驻网关在线（${gw_cnt} 个实例）"
    else
      doc_ok "网关未常驻（执行时按需启动，属正常）"
    fi
    if [[ "$can_persist" == "1" ]]; then
      doc_ok "5.13+ 独立持久化凭证支持已启用（${auth_file}）"
    else
      doc_warn "当前 CLI 不支持 CODEBUDDY_AUTH_FILE_PATH，回退内存态凭证"
    fi
    if [[ "$logged_in" == "1" ]]; then
      if [[ -n "$auth_acc" ]]; then doc_ok "独立网关已授权（账号: ${auth_acc}）"; else doc_ok "独立网关已授权"; fi
    else
      doc_warn "独立网关尚未登录（reason=${auth_reason}）—— 请运行 login 或在右侧控制台点击「去登录」"
    fi

    j_ok="$("$NODE_BIN" -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(j.ok?"1":"0");}catch{process.stdout.write("0");}' "$junc_json")"
    j_status="$("$NODE_BIN" -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.status||""));}catch{}' "$junc_json")"
    j_target="$("$NODE_BIN" -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.target||""));}catch{}' "$junc_json")"
    j_err="$("$NODE_BIN" -e 'try{const j=JSON.parse(process.argv[1]);process.stdout.write(String(j.error||""));}catch{}' "$junc_json")"
    if [[ "$j_ok" == "1" ]]; then
      doc_ok "双端会话同步链接正常（status=${j_status} -> ${j_target}）"
    else
      doc_warn "双端会话同步链接异常: ${j_err}"
    fi

    if [[ $PROBE_FLAG -eq 1 && "$cli_exists" == "1" ]]; then
      p_port="$(select_free_port)"
      if [[ "$p_port" -gt 0 ]]; then
        p_tmp="${TMPDIR:-/tmp}"
        p_start="$("$NODE_BIN" "$GW_SCRIPT" start --cwd "$p_tmp" --port "$p_port" --permission-mode plan --timeout-ms 45000 2>/dev/null || echo '{"ok":false}')"
        p_ok="$("$NODE_BIN" -e 'try{const r=JSON.parse(process.argv[1]);process.stdout.write(r.ok?"1":"0");}catch{process.stdout.write("0");}' "$p_start")"
        if [[ "$p_ok" == "1" ]]; then
          p_pass="$("$NODE_BIN" -e 'const r=JSON.parse(process.argv[1]);process.stdout.write(String(r.password||""));' "$p_start")"
          p_pid="$("$NODE_BIN" -e 'const r=JSON.parse(process.argv[1]);process.stdout.write(String(r.pid||0));' "$p_start")"
          p_mode="$("$NODE_BIN" -e 'const r=JSON.parse(process.argv[1]);process.stdout.write(String(r.authMode||""));' "$p_start")"
          doc_ok "网关可启动 port=${p_port} authMode=${p_mode}"
          set +e
          "$NODE_BIN" "$GW_SCRIPT" probe --port "$p_port" --password "$p_pass" --timeout-ms 60000 >/dev/null 2>&1
          p_rc=$?
          set -e
          if [[ $p_rc -eq 0 ]]; then doc_ok "模型调用可用（真实探测通过）"
          elif [[ $p_rc -eq 4 ]]; then doc_warn "模型调用被拒：需要先登录"
          else doc_warn "模型探测失败（rc=${p_rc}）"
          fi
          if [[ "$p_pid" -gt 0 ]]; then "$NODE_BIN" "$GW_SCRIPT" stop --pid "$p_pid" >/dev/null 2>&1 || true; fi
        else
          doc_fail "网关启动失败"
        fi
      fi
    fi

    if command -v git >/dev/null 2>&1; then
      doc_ok "$(git --version)"
    else
      doc_warn "未找到 git：worktree 隔离与 diff 摘要不可用"
    fi

    probe_file="$STATE_ROOT/.write-probe.$$"
    if printf 'ok' > "$probe_file" 2>/dev/null && [[ "$(cat "$probe_file" 2>/dev/null)" == "ok" ]]; then
      rm -f "$probe_file" 2>/dev/null || true
      doc_ok "状态目录可写 $STATE_ROOT"
    else
      rm -f "$probe_file" 2>/dev/null || true
      doc_fail "状态目录不可写: $STATE_ROOT"
    fi

    if [[ -f "$PLUGIN_DIR/sidecars/workbuddy-console/server.mjs" ]]; then
      doc_ok "右侧控制台文件完整"
    else
      doc_warn "右侧控制台文件缺失"
    fi

    echo ""
    echo "结果: ${OK_COUNT} 项正常, ${WARN_COUNT} 项警告, ${FAIL_COUNT} 项失败"
    if [[ "$FAIL_COUNT" -gt 0 ]]; then
      echo "结论: FAIL"
      exit 5
    fi
    echo "结论: PASS"
    exit 0
    ;;

  cleanup)
    res=$("$NODE_BIN" "$GW_SCRIPT" cleanup)
    "$NODE_BIN" -e 'const r = JSON.parse(process.argv[1]); console.log(`清理完成：过期临时文件 ${r.removedFiles || 0} 个，失效网关记录 ${r.prunedGateways || 0} 条`);' "$res"
    exit 0
    ;;

  list-options)
    cap=$("$NODE_BIN" "$GW_SCRIPT" capabilities)
    "$NODE_BIN" -e '
      const c = JSON.parse(process.argv[1]);
      console.log("- 通道: gateway（codebuddy --serve + ACP）");
      console.log("- models: " + (c.models || []).map(m => m.slug || m).join(", "));
      console.log("- efforts: " + (c.efforts || []).join(", "));
      console.log("- context_windows: " + (c.contextWindows || []).join(", "));
      if (c.projects && c.projects.length) {
        console.log("- projects:");
        for (const p of c.projects) console.log(`  - ${p.name} | ${p.path}`);
      }
    ' "$cap"
    exit 0
    ;;

  sync-options)
    cap=$("$NODE_BIN" "$GW_SCRIPT" capabilities)
    "$NODE_BIN" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const c = JSON.parse(process.argv[1]);
      const skillDir = process.argv[2];
      const pluginDir = process.argv[3];
      const S = "<!-- WORKBUDDY_LIVE_OPTIONS_START -->";
      const E = "<!-- WORKBUDDY_LIVE_OPTIONS_END -->";
      function render(includeSessions) {
        const lines = [
          "- 通道: gateway（codebuddy --serve + ACP）",
          "- models: " + (c.models || []).map(m => m.slug || m).join(", "),
          "- efforts: " + (c.efforts || []).join(", "),
          "- context_windows: " + (c.contextWindows || []).join(", ")
        ];
        if (c.projects && c.projects.length) {
          lines.push("- projects:");
          for (const p of c.projects) lines.push(`  - ${p.name} | ${p.path}`);
          if (includeSessions) {
            lines.push("- project_sessions:");
            for (const p of c.projects.slice(0, 8)) {
              if (!p.sessions || !p.sessions.length) continue;
              lines.push(`  - ${p.name}:`);
              for (const s of p.sessions.slice(0, 6)) lines.push(`    - ${s.id} | ${s.title}`);
            }
          }
        }
        return `${S}\n${lines.join("\n")}\n${E}`;
      }
      const re = new RegExp(S.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + "[\\s\\S]*?" + E.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
      for (const [fp, inc] of [[path.join(skillDir, "SKILL.md"), true], [path.join(pluginDir, "rules", "AGENTS.md"), false]]) {
        if (!fs.existsSync(fp)) continue;
        let txt = fs.readFileSync(fp, "utf8");
        const blk = render(inc);
        txt = re.test(txt) ? txt.replace(re, () => blk) : (txt + "\n\n" + blk + "\n");
        fs.writeFileSync(fp, txt, "utf8");
      }
      console.log("已同步本机模型与项目快照到 SKILL.md 与 rules/AGENTS.md");
    ' "$cap" "$SKILL_DIR" "$PLUGIN_DIR"
    exit 0
    ;;

  list-projects)
    cap=$("$NODE_BIN" "$GW_SCRIPT" capabilities)
    "$NODE_BIN" -e '
      const c = JSON.parse(process.argv[1]);
      if (!c.projects || !c.projects.length) { console.log("（未发现 WorkBuddy 项目）"); process.exit(0); }
      console.log("| 项目 | 工作区 | 会话数 |");
      console.log("| --- | --- | --- |");
      for (const p of c.projects) console.log(`| ${p.name} | ${p.path} | ${(p.sessions || []).length} |`);
    ' "$cap"
    exit 0
    ;;

  list-sessions)
    "$NODE_BIN" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const cp = require("node:child_process");
      const wbDir = process.argv[1], stateRoot = process.argv[2], gwScript = process.argv[3];
      const ws = process.argv[4], allFlag = process.argv[5] === "1", unFlag = process.argv[6] === "1";
      const limit = Number(process.argv[7] || 12), offset = Number(process.argv[8] || 0);
      const norm = (p) => {
        let r = path.resolve(String(p || ""));
        try { if (fs.existsSync(r)) r = fs.realpathSync(r); } catch {}
        return process.platform === "linux" ? r : r.toLowerCase();
      };
      const exOut = cp.spawnSync(process.execPath, [gwScript, "excluded-sessions"], { encoding: "utf8" });
      let excl = new Set();
      try { excl = new Set((JSON.parse(exOut.stdout || "{}").excluded) || []); } catch {}
      const files = [];
      const seen = new Set();
      for (const root of [path.join(wbDir, "projects"), path.join(stateRoot, "cbhome", "projects")]) {
        if (!fs.existsSync(root)) continue;
        for (const d of fs.readdirSync(root, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const dir = path.join(root, d.name);
          for (const f of fs.readdirSync(dir)) {
            if (!f.endsWith(".jsonl")) continue;
            const sid = f.slice(0, -6);
            if (seen.has(sid) || excl.has(sid)) continue;
            seen.add(sid);
            const full = path.join(dir, f);
            const st = fs.statSync(full);
            files.push({ sid, full, mtime: st.mtimeMs });
          }
        }
      }
      files.sort((a, b) => b.mtime - a.mtime);
      const normWs = ws ? norm(ws) : "";
      const matched = [];
      for (const f of files) {
        const head = fs.readFileSync(f.full, "utf8").slice(0, 65536);
        const mCwd = head.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        const cwd = mCwd ? mCwd[1].replace(/\\\\/g, "\\") : "";
        const mTit = head.match(/"aiTitle"\s*:\s*"((?:[^"\\]|\\.)*)"/);
        const title = mTit ? mTit[1] : "（未命名）";
        if (unFlag) {
          if (cwd && !/[\\/]\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(cwd)) continue;
        } else if (!allFlag && normWs) {
          if (!cwd || norm(cwd) !== normWs) continue;
        }
        matched.push({ sid: f.sid, title, cwd, mtime: f.mtime });
      }
      if (!matched.length) { console.log("（没有 WorkBuddy 会话）"); process.exit(0); }
      const slice = matched.slice(offset, offset + limit);
      console.log("| 会话 ID | 标题 | 工作区 |");
      console.log("| --- | --- | --- |");
      for (const s of slice) console.log(`| ${s.sid} | ${s.title} | ${s.cwd || "(未绑定)"} |`);
    ' "$WB_CONFIG_DIR" "$STATE_ROOT" "$GW_SCRIPT" "$WORKSPACE" "$ALL_FLAG" "$UNASSIGNED_FLAG" "$LIMIT" "$OFFSET"
    exit 0
    ;;

  show-session)
    SID="${SESSION:-$WORKSPACE}"
    if [[ -z "$SID" ]]; then echo "ERROR: show-session 需要会话 ID" >&2; exit 2; fi
    sum_json="$(read_session_summary_json "$SID" "$TURNS")"
    found="$("$NODE_BIN" -e 'const s=JSON.parse(process.argv[1]);process.stdout.write(s.found?"1":"0");' "$sum_json")"
    if [[ "$found" != "1" ]]; then
      echo "ERROR: 未找到会话文件 $SID" >&2
      exit 3
    fi
    if [[ -n "$RUN_ID" || -n "$CONV_ID" ]]; then
      sync_fields="$("$NODE_BIN" -e '
        const s = JSON.parse(process.argv[1]);
        const ws = String(process.argv[2] || "").replace(/[\\/]+$/, "");
        const sid = process.argv[3];
        const proj = process.argv[4];
        const model = process.argv[5];
        const effort = process.argv[6];
        const cw = process.argv[7];
        const out = {
          status: "ready",
          mode: "resume",
          workspace: ws,
          ws_key: ws,
          session: sid,
          session_id: sid,
          session_title: s.title || "",
          imported_turns: Number(s.total || 0),
          summary_preview: String(s.markdown || "").slice(0, 600),
        };
        if (proj) { out.project = proj; out.project_name = proj; }
        if (model) out.model = model;
        if (effort && model !== "antigravity-only") out.effort = effort;
        if (/^\d+$/.test(cw) && model !== "antigravity-only") out.context_window = Number(cw);
        process.stdout.write(JSON.stringify(out));
      ' "$sum_json" "$WORKSPACE" "$SID" "$PROJECT" "$MODEL" "$EFFORT" "$CONTEXT_WINDOW")"
      mutate_status "$sync_fields"
    fi
    "$NODE_BIN" -e 'const s=JSON.parse(process.argv[1]);process.stdout.write(s.markdown||"");' "$sum_json"
    exit 0
    ;;

  set-status)
    if [[ "$STATUS_VAL" == "exited" ]]; then
      cur_st="$(read_bound_field status)"
      if [[ "$cur_st" == "running" ]]; then
        echo "ERROR: 任务仍在运行，请先停止再退出 /workbuddy" >&2
        exit 1
      fi
    fi
    fields_json=$("$NODE_BIN" -e '
      const out = { status: process.argv[1] };
      const bound = new Set(String(process.argv[2] || "").split(/\s+/).filter(Boolean));
      if (process.argv[3]) { out.workspace = process.argv[3].replace(/[\\/]+$/, ""); out.ws_key = out.workspace; }
      if (bound.has("project")) { out.project = process.argv[4]; out.project_name = process.argv[4]; }
      if (bound.has("session")) { out.session = process.argv[5]; out.session_id = process.argv[5]; }
      if (bound.has("session_title")) { out.session_title = process.argv[6]; }
      if (bound.has("model")) {
        out.model = process.argv[7];
        if (out.model === "antigravity-only") { out.effort = ""; out.context_window = ""; }
      }
      if (bound.has("effort") && out.model !== "antigravity-only") out.effort = process.argv[8];
      if (bound.has("context_window") && out.model !== "antigravity-only") {
        out.context_window = /^\d+$/.test(process.argv[9]) ? Number(process.argv[9]) : "";
      }
      if (out.status === "exited") out.finished_at = Math.floor(Date.now() / 1000);
      process.stdout.write(JSON.stringify(out));
    ' "$STATUS_VAL" "$BOUND_KEYS" "$WORKSPACE" "$PROJECT" "$SESSION" "$SESSION_TITLE" "$MODEL" "$EFFORT" "$CONTEXT_WINDOW")
    mutate_status "$fields_json"
    echo "状态已更新: $STATUS_VAL"
    exit 0
    ;;

  login)
    ws="${WORKSPACE:-$(read_bound_field workspace)}"
    [[ -z "$ws" || ! -d "$ws" ]] && ws="$HOME"
    eff_model="${MODEL:-$(read_bound_field model)}"
    [[ "$eff_model" == "antigravity-only" ]] && eff_model=""
    eff_effort="${EFFORT:-$(read_bound_field effort)}"
    gw_json="$(start_gateway_json "$ws" "acceptEdits" "$eff_model" "$eff_effort")"
    gw_port=$("$NODE_BIN" -e 'const g=JSON.parse(process.argv[1]); if(!g.ok) process.exit(1); process.stdout.write(String(g.port));' "$gw_json")
    gw_pass=$("$NODE_BIN" -e 'const g=JSON.parse(process.argv[1]); process.stdout.write(String(g.password));' "$gw_json")
    gw_pid=$("$NODE_BIN" -e 'const g=JSON.parse(process.argv[1]); process.stdout.write(String(g.pid||0));' "$gw_json")
    gw_reused=$("$NODE_BIN" -e 'const g=JSON.parse(process.argv[1]); process.stdout.write(g.reused?"1":"0");' "$gw_json")
    echo "==> 网关就绪 port=$gw_port pid=$gw_pid cwd=$ws"
    if "$NODE_BIN" "$GW_SCRIPT" probe --port "$gw_port" --password "$gw_pass" --timeout-ms 60000 >/dev/null 2>&1; then
      echo "==> 模型调用已可用，无需重新登录。"
      if [[ $EPHEMERAL_GW_FLAG -eq 1 && "$gw_reused" == "0" && "$gw_pid" -gt 0 ]]; then
        "$NODE_BIN" "$GW_SCRIPT" stop --pid "$gw_pid" >/dev/null 2>&1 || true
      fi
      exit 0
    fi
    url_json=$("$NODE_BIN" "$GW_SCRIPT" login-url --port "$gw_port" --password "$gw_pass")
    auth_url=$("$NODE_BIN" -e 'const u=JSON.parse(process.argv[1]); process.stdout.write(String(u.authUrl || ""));' "$url_json")
    if [[ -z "$auth_url" ]]; then echo "ERROR: 网关未返回登录链接" >&2; exit 1; fi
    echo ""
    echo "请在浏览器打开以下链接完成登录（一次性链接，完成后凭证将隔离持久化）："
    echo "$auth_url"
    echo ""
    if [[ "${LOGIN_WAIT_SECONDS:-0}" -gt 0 ]]; then
      echo "正在等待授权（最多 ${LOGIN_WAIT_SECONDS} 秒，每 8 秒探测一次）..."
      deadline=$(( $(date +%s) + LOGIN_WAIT_SECONDS ))
      while [[ "$(date +%s)" -lt "$deadline" ]]; do
        sleep 8
        if "$NODE_BIN" "$GW_SCRIPT" probe --port "$gw_port" --password "$gw_pass" --timeout-ms 60000 >/dev/null 2>&1; then
          echo "==> 授权成功，凭证已持久化，模型调用已可用。"
          if [[ $EPHEMERAL_GW_FLAG -eq 1 && "$gw_reused" == "0" && "$gw_pid" -gt 0 ]]; then
            "$NODE_BIN" "$GW_SCRIPT" stop --pid "$gw_pid" >/dev/null 2>&1 || true
          fi
          exit 0
        fi
      done
      echo "==> 仍在等待授权。网关保持运行以便回调落盘；完成浏览器登录后运行 doctor 复查。"
      echo "==> 网关 pid=$gw_pid port=$gw_port"
    fi
    exit 0
    ;;

  init-shared)
    if [[ -z "$WORKSPACE" || ! -d "$WORKSPACE" ]]; then echo "ERROR: 需要有效工作区" >&2; exit 2; fi
    if [[ ! -f "$WORKSPACE/AGENTS.md" ]]; then
      cat > "$WORKSPACE/AGENTS.md" <<'EOF'
# AGENTS.md

本文件供 Antigravity 与 WorkBuddy 双端共享项目约定。

## 红线
- 不得擅自 git commit / push / reset --hard。
- 不得修改与本任务无关的文件。
EOF
      echo "已创建 $WORKSPACE/AGENTS.md"
    fi
    mkdir -p "$WORKSPACE/.agents"
    if [[ ! -f "$WORKSPACE/.agents/state.md" ]]; then
      printf "# 共享状态\n\n- 更新于: %s\n- 当前里程碑:\n" "$(date '+%Y-%m-%d %H:%M')" > "$WORKSPACE/.agents/state.md"
      echo "已创建 $WORKSPACE/.agents/state.md"
    fi
    exit 0
    ;;

  cleanup-worktree)
    if [[ -z "$WORKSPACE" ]]; then echo "ERROR: 需要 worktree 路径" >&2; exit 2; fi
    if [[ ! -d "$WORKSPACE" ]]; then echo "路径不存在，跳过: $WORKSPACE"; exit 0; fi
    dirty="$(git -C "$WORKSPACE" status --porcelain 2>/dev/null || true)"
    if [[ -n "$dirty" && $FORCE_FLAG -eq 0 ]]; then
      echo "ERROR: worktree 有未提交改动，拒绝清理。确认后加 --force。" >&2
      exit 2
    fi
    common_dir="$(git -C "$WORKSPACE" rev-parse --git-common-dir 2>/dev/null || true)"
    if [[ -z "$common_dir" ]]; then echo "ERROR: 无法定位 worktree 所属主仓库: $WORKSPACE" >&2; exit 1; fi
    if [[ "$common_dir" != /* && ! "$common_dir" =~ ^[A-Za-z]: ]]; then
      common_dir="$(cd "$WORKSPACE/$common_dir" && pwd)"
    fi
    main_repo="$(dirname "$common_dir")"
    branch_name="$(git -C "$WORKSPACE" rev-parse --abbrev-ref HEAD 2>/dev/null || true)"
    if [[ $FORCE_FLAG -eq 1 ]]; then git -C "$main_repo" worktree remove --force "$WORKSPACE"; else git -C "$main_repo" worktree remove "$WORKSPACE"; fi
    if [[ $DELETE_BRANCH_FLAG -eq 1 ]]; then
      [[ -z "$branch_name" || "$branch_name" == "HEAD" ]] && branch_name="$(basename "$WORKSPACE")"
      if [[ $FORCE_FLAG -eq 1 ]]; then git -C "$main_repo" branch -D "$branch_name" >/dev/null 2>&1 || true; else git -C "$main_repo" branch -d "$branch_name" >/dev/null 2>&1 || true; fi
    fi
    echo "已清理 worktree: $WORKSPACE"
    exit 0
    ;;

  execute|review|resume|fork)
    if [[ -z "$WORKSPACE" || ! -d "$WORKSPACE" ]]; then
      echo "ERROR: 工作区不存在: $WORKSPACE" >&2
      exit 2
    fi
    if [[ ${#IMAGES[@]} -gt 0 ]]; then
      for img in "${IMAGES[@]}"; do
        if [[ ! -f "$img" ]]; then
          echo "ERROR: 图片文件不存在: $img" >&2
          exit 2
        fi
      done
    fi

    SPEC="$PROMPT"
    if [[ -n "$INPUT_FILE" ]]; then
      if [[ ! -f "$INPUT_FILE" ]]; then echo "ERROR: 规格文件不存在: $INPUT_FILE" >&2; exit 2; fi
      SPEC="$(cat "$INPUT_FILE")"
    fi
    if [[ -z "$SPEC" ]]; then echo "ERROR: 需要 --prompt 或输入文件" >&2; exit 2; fi

    EFF_MODEL="${MODEL:-$(read_bound_field model)}"
    EFF_EFFORT="${EFFORT:-$(read_bound_field effort)}"
    EFF_CTX="${CONTEXT_WINDOW:-$(read_bound_field context_window)}"
    if [[ "$EFF_MODEL" == "antigravity-only" ]]; then
      echo "ERROR: 当前对话已锁定为「仅用 Antigravity (antigravity-only)」，禁止调用 WorkBuddy 网关。" >&2
      exit 5
    fi

    # 校验 --structured / --schema（fail-closed）
    USE_STRUCTURED=0
    SCHEMA_PATH=""
    if [[ $STRUCTURED_FLAG -eq 1 || -n "$SCHEMA" ]]; then
      USE_STRUCTURED=1
      SCHEMA_PATH="${SCHEMA:-$SKILL_DIR/resources/report.schema.json}"
      if [[ ! -f "$SCHEMA_PATH" ]]; then
        echo "ERROR: 结构化 Schema 文件不存在: $SCHEMA_PATH" >&2
        exit 2
      fi
      if ! "$NODE_BIN" -e 'JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));' "$SCHEMA_PATH" >/dev/null 2>&1; then
        echo "ERROR: Schema JSON 无法解析: $SCHEMA_PATH" >&2
        exit 2
      fi
    fi

    # 隔离 Git worktree（fail-closed：非 Git 仓库直接失败，绝不降级写主工作区）
    USE_WORKTREE=0
    if [[ $WORKTREE_FLAG -eq 1 ]]; then
      if ! command -v git >/dev/null 2>&1 || ! git -C "$WORKSPACE" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
        echo "ERROR: --worktree 需要 Git 仓库，拒绝降级到主工作区。" >&2
        exit 2
      fi
      WT_ROOT="$STATE_ROOT/worktrees"
      mkdir -p "$WT_ROOT"
      WT_NAME="wb-$(date '+%m%d%H%M%S')"
      WT_PATH="$WT_ROOT/$WT_NAME"
      if ! git -C "$WORKSPACE" worktree add "$WT_PATH" -b "$WT_NAME" >/dev/null 2>&1; then
        if ! git -C "$WORKSPACE" worktree add "$WT_PATH" >/dev/null 2>&1; then
          echo "ERROR: git worktree add 失败" >&2
          exit 2
        fi
      fi
      WORKSPACE="$WT_PATH"
      USE_WORKTREE=1
      echo "==> [WorkBuddy] 已创建隔离 worktree: $WT_PATH"
    fi

    SESSION_FILE=""
    if [[ -n "$OUTPUT_FILE" ]]; then SESSION_FILE="${OUTPUT_FILE}.session_id"; fi
    if [[ "$MODE" == "execute" && -n "$SESSION_FILE" && -f "$SESSION_FILE" ]]; then rm -f "$SESSION_FILE"; fi

    EFF_SESSION="$SESSION"
    if [[ -z "$EFF_SESSION" && ( "$MODE" == "resume" || "$MODE" == "fork" ) && $LAST_FLAG -eq 1 ]]; then
      EFF_SESSION="$(find_latest_session_id "$WORKSPACE" "$ALL_FLAG")"
      if [[ -z "$EFF_SESSION" ]]; then
        echo "ERROR: --last 未找到可续聊的本地会话。" >&2
        exit 2
      fi
      echo "==> [WorkBuddy] --last 自动匹配最近会话: $EFF_SESSION"
    fi
    if [[ -z "$EFF_SESSION" && ( "$MODE" == "resume" || "$MODE" == "fork" ) && -n "$SESSION_FILE" && -f "$SESSION_FILE" ]]; then
      EFF_SESSION="$(head -n 1 "$SESSION_FILE" | tr -d '\r\n')"
      [[ -n "$EFF_SESSION" ]] && echo "==> [WorkBuddy] 从伴生会话文件读取目标会话: $EFF_SESSION"
    fi
    if [[ -z "$EFF_SESSION" && ( "$MODE" == "resume" || "$MODE" == "fork" ) ]]; then
      EFF_SESSION="$(read_bound_field session_id)"
    fi

    ACP_MODE="acceptEdits"
    [[ "$MODE" == "review" || $READ_ONLY_FLAG -eq 1 ]] && ACP_MODE="plan"

    gw_json="$(start_gateway_json "$WORKSPACE" "acceptEdits" "$EFF_MODEL" "$EFF_EFFORT")"
    gw_port=$("$NODE_BIN" -e 'const g=JSON.parse(process.argv[1]); if(!g.ok){console.error(g.error||"gateway start failed");process.exit(1);} process.stdout.write(String(g.port));' "$gw_json")
    gw_pass=$("$NODE_BIN" -e 'const g=JSON.parse(process.argv[1]); process.stdout.write(String(g.password));' "$gw_json")
    gw_pid=$("$NODE_BIN" -e 'const g=JSON.parse(process.argv[1]); process.stdout.write(String(g.pid||0));' "$gw_json")
    gw_reused=$("$NODE_BIN" -e 'const g=JSON.parse(process.argv[1]); process.stdout.write(g.reused?"1":"0");' "$gw_json")

    echo "==> [WorkBuddy] 网关就绪 port=$gw_port reused=$gw_reused mode=$ACP_MODE${EFF_MODEL:+ model=$EFF_MODEL}${EFF_EFFORT:+ effort=$EFF_EFFORT}${EFF_CTX:+ ctx=$EFF_CTX}"

    ACP_RESUME_SESSION=""
    FORK_SOURCE_SID=""
    if [[ -n "$EFF_SESSION" ]]; then
      sf_json="$(read_session_summary_json "$EFF_SESSION" 10)"
      sf_found="$("$NODE_BIN" -e 'const s=JSON.parse(process.argv[1]);process.stdout.write(s.found?"1":"0");' "$sf_json")"
      if [[ "$MODE" == "fork" ]]; then
        FORK_SOURCE_SID="$EFF_SESSION"
        if [[ "$sf_found" == "1" ]]; then
          sf_total="$("$NODE_BIN" -e 'const s=JSON.parse(process.argv[1]);process.stdout.write(String(s.total||0));' "$sf_json")"
          sf_md="$("$NODE_BIN" -e 'const s=JSON.parse(process.argv[1]);process.stdout.write(s.markdown||"");' "$sf_json")"
          SPEC="$(printf '<system-reminder data-role="fork-history">\n以下是该会话的历史上下文（用于分支接续，不是当前任务）：\n%s\n</system-reminder>\n\n%s' "$sf_md" "$SPEC")"
          echo "==> [WorkBuddy] 分支新会话：已导入历史 $EFF_SESSION（${sf_total} 回合）"
        else
          echo "==> [WorkBuddy] 警告：未找到分支源会话文件 $EFF_SESSION，将按全新会话执行。"
        fi
      elif [[ "$MODE" == "resume" ]]; then
        if [[ "$sf_found" == "1" ]]; then
          ACP_RESUME_SESSION="$EFF_SESSION"
          sf_total="$("$NODE_BIN" -e 'const s=JSON.parse(process.argv[1]);process.stdout.write(String(s.total||0));' "$sf_json")"
          echo "==> [WorkBuddy] ACP 原位续聊目标会话 $EFF_SESSION（已有 ${sf_total} 回合，将直接追加到同一 .jsonl）"
        else
          echo "==> [WorkBuddy] 警告：本地未找到会话文件 $EFF_SESSION，将由 ACP 尝试新建会话。"
        fi
      fi
    fi

    RUN_DIR="$STATE_ROOT"
    if [[ -n "$OUTPUT_FILE" ]]; then RUN_DIR="$(dirname "$OUTPUT_FILE")"; mkdir -p "$RUN_DIR"; fi
    STAMP="$(date '+%Y%m%d-%H%M%S')"
    PROMPT_FILE="$RUN_DIR/wb-prompt-$STAMP.txt"
    EVENTS_FILE="$RUN_DIR/wb-events-$STAMP.jsonl"
    OUT_LAST="$RUN_DIR/wb-last-$STAMP.md"

    # 使用 Node 组装最终提示词（与 run-workbuddy.ps1 完全一致：支持 review/adversarial/base、worktree、schema）
    "$NODE_BIN" -e '
      const fs = require("node:fs");
      const [outFp, mode, ws, spec, inputFile, useWt, useSchema, schemaPath, acpResume, advFlag, baseRef] = process.argv.slice(1);
      const isShort = !inputFile && useWt !== "1" && useSchema !== "1" && spec.length <= 48 && !/[\r\n]/.test(spec);
      let full = "";
      if (mode === "review") {
        let role = advFlag === "1"
          ? `You are a Red-Team Adversarial Code and Design Auditor. You are in STRICT READ-ONLY mode inside ${ws} - do not modify any file. Do NOT praise the code; actively try to break it. Hunt for flawed assumptions, edge-case crashes, race conditions, state/locking bugs, security boundary gaps and silent failure modes. Report findings grouped by severity (P0/P1/P2/P3) with exact file:line references and minimal reproduction paths.`
          : `You are a Principal Code Reviewer and Architecture Auditor. You are in STRICT READ-ONLY mode inside ${ws} - do not modify any file. Report concrete findings grouped by severity (Critical / Warning / Suggestion) with exact file:line references and actionable fixes.`;
        if (baseRef) role += ` Focus on changes relative to base ref \x27${baseRef}\x27 (inspect git diff ${baseRef}...HEAD and any uncommitted changes).`;
        full = `<system-reminder data-role="antigravity-review">\n${role}\n</system-reminder>\n\n${spec}`;
      } else if (mode === "resume" && acpResume) {
        full = spec;
      } else if (mode === "execute" && isShort) {
        full = spec;
      } else {
        full = [
          "<system-reminder data-role=\"antigravity-workflow\">",
          "You are the Principal Software Engineer in a Google Antigravity + WorkBuddy workflow.",
          "Antigravity owns the WHY and the final review; you own the HOW.",
          "Working directory: " + ws,
          "",
          "Rules:",
          "- Respect the scope boundaries in the user\x27s task; do not touch unrelated files.",
          "- Match existing codebase conventions (naming, layering, error handling).",
          "- Never dump large files or hundreds of raw log lines into the final answer; summarize.",
          "- Do not run git commit, git push, git reset --hard or git checkout -- unless explicitly requested.",
          "- Leave changes uncommitted for Antigravity\x27s independent review.",
          "- Before finishing, run the relevant build / typecheck / lint / test commands and fix failures.",
          "Deliver a concise report: what changed (file list), why, and the verification commands you ran with their results.",
          "</system-reminder>",
          "",
          spec,
        ].join("\n");
      }
      if (useWt === "1") {
        full = `<system-reminder data-role="antigravity-worktree">\nYou are working inside a dedicated git worktree at ${ws}. Do not switch branches.\n</system-reminder>\n\n` + full;
      }
      if (useSchema === "1" && schemaPath && fs.existsSync(schemaPath)) {
        const st = fs.readFileSync(schemaPath, "utf8");
        full = `<system-reminder data-role="antigravity-schema">\nYou MUST output ONLY a single valid JSON object conforming strictly to the JSON Schema below (no extra commentary outside JSON):\n${st}\n</system-reminder>\n\n` + full;
      }
      fs.writeFileSync(outFp, full, "utf8");
    ' "$PROMPT_FILE" "$MODE" "$WORKSPACE" "$SPEC" "$INPUT_FILE" "$USE_WORKTREE" "$USE_STRUCTURED" "$SCHEMA_PATH" "$ACP_RESUME_SESSION" "$ADVERSARIAL_FLAG" "$BASE_REF"

    OLD_BOUND_SID="$(read_bound_field session_id)"
    STARTED_AT="$(date +%s)"
    mutate_status "$("$NODE_BIN" -e '
      const patch = {status:"running",mode:process.argv[1],workspace:process.argv[2],ws_key:process.argv[2],started_at:Number(process.argv[3]),run_id:process.argv[4],runner_pid:Number(process.argv[5]),events_file:process.argv[6],model:process.argv[7],effort:process.argv[8],context_window:/^\d+$/.test(process.argv[9])?Number(process.argv[9]):"",config_warnings:"",auth_required:false};
      if (process.argv[1] === "execute" && !process.argv[10]) { patch.session = ""; patch.session_id = ""; patch.session_title = process.argv[11] || ""; }
      process.stdout.write(JSON.stringify(patch));
    ' "$MODE" "$WORKSPACE" "$STARTED_AT" "$STAMP" "$$" "$EVENTS_FILE" "$EFF_MODEL" "$EFF_EFFORT" "$EFF_CTX" "$EFF_SESSION" "$SESSION_TITLE")"

    HB_MS="${WORKBUDDY_HEARTBEAT_MS:-25000}"
    GW_ARGS=("run" "--port" "$gw_port" "--password" "$gw_pass" "--cwd" "$WORKSPACE" "--mode" "$ACP_MODE" "--text-file" "$PROMPT_FILE" "--events" "$EVENTS_FILE" "--out" "$OUT_LAST" "--timeout-ms" "$((TIMEOUT_SECONDS * 1000))" "--heartbeat-ms" "$HB_MS")
    if [[ -n "$ACP_RESUME_SESSION" ]]; then GW_ARGS+=("--session" "$ACP_RESUME_SESSION"); fi
    [[ -n "$EFF_MODEL" ]] && GW_ARGS+=("--model" "$EFF_MODEL")
    [[ -n "$EFF_EFFORT" ]] && GW_ARGS+=("--effort" "$EFF_EFFORT")
    [[ "$EFF_CTX" =~ ^[0-9]+$ ]] && GW_ARGS+=("--context-window" "$EFF_CTX")
    [[ $NO_QUEUE_FLAG -eq 1 ]] && GW_ARGS+=("--no-queue-on-lock")
    if [[ ${#IMAGES[@]} -gt 0 ]]; then
      for img in "${IMAGES[@]}"; do GW_ARGS+=("--image" "$img"); done
    fi

    set +e
    RUN_OUT="$("$NODE_BIN" "$GW_SCRIPT" "${GW_ARGS[@]}")"
    RUN_RC=$?
    set -e
    END_AT="$(date +%s)"
    DUR=$((END_AT - STARTED_AT))

    if [[ $RUN_RC -eq 4 ]]; then
      mutate_status "$("$NODE_BIN" -e 'process.stdout.write(JSON.stringify({status:"error",runner_pid:null,finished_at:Number(process.argv[1]),duration_s:Number(process.argv[2]),exit_code:4,auth_required:true,summary_preview:"AUTH_REQUIRED"}));' "$END_AT" "$DUR")"
      echo "==> [WorkBuddy] HINT: AUTH_REQUIRED，请运行 login 登录"
      exit 4
    fi
    if [[ $RUN_RC -eq 7 ]]; then
      mutate_status "$("$NODE_BIN" -e 'process.stdout.write(JSON.stringify({status:"error",runner_pid:null,finished_at:Number(process.argv[1]),duration_s:Number(process.argv[2]),exit_code:7,auth_required:false,summary_preview:"WRITER_OCCUPIED"}));' "$END_AT" "$DUR")"
      echo "==> [WorkBuddy] HINT_WRITER_OCCUPIED: WorkBuddy 桌面端正占用写锁。"
      exit 7
    fi

    NEW_SID=$("$NODE_BIN" -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.sessionId||""));}catch{}' "$RUN_OUT")
    NEW_SID="${NEW_SID:-$EFF_SESSION}"
    CFG_WARN=$("$NODE_BIN" -e 'try{const o=JSON.parse(process.argv[1]);if(Array.isArray(o.configWarnings)&&o.configWarnings.length)process.stdout.write(o.configWarnings.join("; "));}catch{}' "$RUN_OUT")
    [[ -n "$CFG_WARN" ]] && echo "==> [WorkBuddy] 配置提示: $CFG_WARN"

    if [[ -n "$SESSION_FILE" && -n "$NEW_SID" ]]; then
      if [[ "$MODE" != "fork" || "$NEW_SID" != "$FORK_SOURCE_SID" ]]; then
        printf '%s\n' "$NEW_SID" > "$SESSION_FILE"
      fi
    fi

    # 收集 Git 改动快照 + 结构化 JSON 校验 + 组装输出报告
    GIT_STATUS_SHORT=""
    GIT_DIFF_STAT=""
    REPORT_FILE="$RUN_DIR/wb-run-$STAMP.md"
    post_meta="$("$NODE_BIN" -e '
      const fs = require("node:fs");
      const path = require("node:path");
      const cp = require("node:child_process");
      const [outLast, outFile, reportFile, ws, runOutStr, dur, useStruct, schemaPath, cfgWarn] = process.argv.slice(1);
      const finalText = fs.existsSync(outLast) ? fs.readFileSync(outLast, "utf8") : "";
      let runObj = {};
      try { runObj = JSON.parse(runOutStr || "{}"); } catch {}
      let isRepo = false, statusShort = "", diffStat = "", diffHead = "";
      try {
        const chk = cp.spawnSync("git", ["-C", ws, "rev-parse", "--is-inside-work-tree"], { encoding: "utf8", timeout: 5000 });
        if (chk.status === 0) {
          isRepo = true;
          statusShort = (cp.spawnSync("git", ["-C", ws, "status", "--short"], { encoding: "utf8", timeout: 5000 }).stdout || "").split(/\r?\n/).slice(0, 80).join("\n").trimEnd();
          diffStat = (cp.spawnSync("git", ["-C", ws, "diff", "--stat"], { encoding: "utf8", timeout: 5000 }).stdout || "").split(/\r?\n/).slice(0, 60).join("\n").trimEnd();
          const dhLines = (cp.spawnSync("git", ["-C", ws, "diff", "HEAD"], { encoding: "utf8", timeout: 8000 }).stdout || "").split(/\r?\n/);
          diffHead = dhLines.length > 200 ? (dhLines.slice(0, 200).join("\n") + "\n...(diff 超过 200 行已截断)") : dhLines.join("\n").trimEnd();
        }
      } catch {}

      const lines = [
        finalText.trimEnd(),
        "",
        "---",
        "## 执行摘要",
        "",
        "- runId: " + (runObj.runId || "unknown"),
        "- 耗时: " + dur + " 秒",
        "- 工具调用: " + (runObj.toolCalls || 0),
        "- 会话: " + (runObj.sessionId || "(未知)"),
        "- 工作区: " + ws,
      ];
      if (cfgWarn) lines.push("- 配置提示: " + cfgWarn);
      if (isRepo) {
        lines.push("", "### git status --short", "```", statusShort, "```", "### git diff --stat", "```", diffStat, "```", "### git diff HEAD", "```diff", diffHead, "```");
      }
      const report = lines.join("\n") + "\n";
      fs.writeFileSync(reportFile, report, "utf8");

      let structMsg = "";
      let structuredValid = false;
      let structuredJson = "";
      if (useStruct === "1" && finalText) {
        let cand = finalText.trim();
        const m = cand.match(/```(?:json)?\s*(\{[\s\S]*\})\s*```/);
        if (m) cand = m[1].trim();
        else {
          const i1 = cand.indexOf("{"), i2 = cand.lastIndexOf("}");
          if (i1 >= 0 && i2 > i1) cand = cand.slice(i1, i2 + 1).trim();
        }
        try {
          const parsed = JSON.parse(cand);
          const sch = JSON.parse(fs.readFileSync(schemaPath, "utf8"));
          const req = Array.isArray(sch && sch.required) ? sch.required : [];
          const missing = req.filter((k) => !(k in parsed));
          if (missing.length === 0) {
            structuredValid = true;
            structuredJson = cand;
            structMsg = `==> [WorkBuddy] 结构化 JSON 报告校验通过（schema=${path.basename(schemaPath)}）`;
          } else {
            structMsg = `==> [WorkBuddy] 警告：结构化报告缺少必填字段: ${missing.join(", ")}`;
          }
        } catch {
          structMsg = "==> [WorkBuddy] 警告：结构化报告非合法 JSON，已保留完整原始输出";
        }
      }
      if (outFile) {
        fs.writeFileSync(outFile, (structuredValid && structuredJson) ? structuredJson : report, "utf8");
      }
      process.stdout.write(JSON.stringify({ statusShort, diffStat, structMsg }));
    ' "$OUT_LAST" "$OUTPUT_FILE" "$REPORT_FILE" "$WORKSPACE" "$RUN_OUT" "$DUR" "$USE_STRUCTURED" "$SCHEMA_PATH" "$CFG_WARN")"

    GIT_STATUS_SHORT="$("$NODE_BIN" -e 'const m=JSON.parse(process.argv[1]);process.stdout.write(m.statusShort||"");' "$post_meta")"
    GIT_DIFF_STAT="$("$NODE_BIN" -e 'const m=JSON.parse(process.argv[1]);process.stdout.write(m.diffStat||"");' "$post_meta")"
    STRUCT_MSG="$("$NODE_BIN" -e 'const m=JSON.parse(process.argv[1]);process.stdout.write(m.structMsg||"");' "$post_meta")"
    [[ -n "$STRUCT_MSG" ]] && echo "$STRUCT_MSG"

    RESOLVED_TITLE="$SESSION_TITLE"
    if [[ -z "$RESOLVED_TITLE" && "$MODE" == "resume" && -n "$NEW_SID" && "$NEW_SID" == "$OLD_BOUND_SID" ]]; then
      RESOLVED_TITLE="$(read_bound_field session_title)"
    fi
    if [[ $RUN_RC -eq 0 && -n "$NEW_SID" ]]; then
      SYNC_ARGS=("sync-db" "--session" "$NEW_SID" "--cwd" "$WORKSPACE" "--status" "completed")
      [[ -n "$RESOLVED_TITLE" ]] && SYNC_ARGS+=("--title" "$RESOLVED_TITLE")
      [[ -n "$EFF_MODEL" ]] && SYNC_ARGS+=("--model" "$EFF_MODEL")
      [[ -n "$EFF_EFFORT" ]] && SYNC_ARGS+=("--effort" "$EFF_EFFORT")
      [[ "$EFF_CTX" =~ ^[0-9]+$ ]] && SYNC_ARGS+=("--context-window" "$EFF_CTX")
      SYNC_OUT="$("$NODE_BIN" "$GW_SCRIPT" "${SYNC_ARGS[@]}" 2>/dev/null || true)"
      if [[ -z "$RESOLVED_TITLE" && -n "$SYNC_OUT" ]]; then
        RESOLVED_TITLE=$("$NODE_BIN" -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(o.title||""));}catch{}' "$SYNC_OUT")
      fi
    fi

    FINAL_STATUS="error"
    [[ $RUN_RC -eq 0 ]] && FINAL_STATUS="done"
    SUMMARY="$(head -c 600 "$OUT_LAST" 2>/dev/null || true)"
    CREDIT_VAL=$("$NODE_BIN" -e 'try{const o=JSON.parse(process.argv[1]);process.stdout.write(String(Number(o.credit||0)));}catch{process.stdout.write("0");}' "$RUN_OUT")
    USAGE_STR=$("$NODE_BIN" -e 'try{const o=JSON.parse(process.argv[1]);const u=o.usage;if(u&&(u.inputTokens||u.outputTokens))process.stdout.write(`tokens: in=${u.inputTokens||0} out=${u.outputTokens||0}`);}catch{}' "$RUN_OUT")
    mutate_status "$("$NODE_BIN" -e 'process.stdout.write(JSON.stringify({status:process.argv[1],runner_pid:null,finished_at:Number(process.argv[2]),duration_s:Number(process.argv[3]),exit_code:Number(process.argv[4]),auth_required:false,session:process.argv[5],session_id:process.argv[5],session_title:process.argv[9]||"",summary_preview:process.argv[6],credit:Number(process.argv[7]||0),usage:process.argv[8]||"",config_warnings:process.argv[10]||"",git_status:process.argv[11]||"",git_diff_stat:process.argv[12]||""}));' "$FINAL_STATUS" "$END_AT" "$DUR" "$RUN_RC" "$NEW_SID" "$SUMMARY" "$CREDIT_VAL" "$USAGE_STR" "$RESOLVED_TITLE" "$CFG_WARN" "$GIT_STATUS_SHORT" "$GIT_DIFF_STAT")"

    if [[ -f "$REPORT_FILE" ]]; then
      cat "$REPORT_FILE"
    elif [[ -f "$OUT_LAST" ]]; then
      cat "$OUT_LAST"
    fi
    if [[ $EPHEMERAL_GW_FLAG -eq 1 && "$gw_reused" == "0" && "$gw_pid" -gt 0 ]]; then
      "$NODE_BIN" "$GW_SCRIPT" stop --pid "$gw_pid" >/dev/null 2>&1 || true
    fi
    "$NODE_BIN" "$GW_SCRIPT" cleanup --max-age-hours 48 --keep 30 >/dev/null 2>&1 || true
    exit $RUN_RC
    ;;
esac
