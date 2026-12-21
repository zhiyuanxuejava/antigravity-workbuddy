/**
 * Sidecar backend for the WorkBuddy Console panel (`workbuddy-collaborator`).
 *
 * Responsibilities:
 *   - Shares `status.json.write.lock` with the runner scripts for atomic multi-conversation state.
 *   - Verifies gateway authentication via live gateway API and isolated 5.13+ credential storage.
 *   - Maintains strict per-conversation isolation with focus-based auto-reconnect.
 *   - Parses WorkBuddy 5.13+ `.jsonl` transcripts (reasoning, tool calls/results, attachments, credits).
 *   - Aggregates live ACP capabilities, `models.json`, `workbuddy.db` history, and custom models.
 *   - Exposes `POST /api/login` for in-panel one-click OAuth link retrieval.
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import http from "node:http";
import { createRequire } from "node:module";
import { execFile, execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const _require = createRequire(import.meta.url);
let _DatabaseSync = null;
let _sqliteChecked = false;
function getDatabaseSync() {
  if (!_sqliteChecked) {
    _sqliteChecked = true;
    try {
      const mod = _require("node:sqlite");
      if (mod && typeof mod.DatabaseSync === "function") _DatabaseSync = mod.DatabaseSync;
    } catch {}
  }
  return _DatabaseSync;
}

const WB_HOME = process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), ".workbuddy");
function resolveDesktopDbPath() {
  const primary = path.join(WB_HOME, "workbuddy.db");
  if (fs.existsSync(primary) || process.env.WORKBUDDY_CONFIG_DIR) return primary;
  if (process.platform === "darwin") {
    const appSupportDb = path.join(os.homedir(), "Library", "Application Support", "WorkBuddy", "workbuddy.db");
    if (fs.existsSync(appSupportDb)) return appSupportDb;
  }
  return primary;
}
const WB_DB = resolveDesktopDbPath();
const PROJECTS_DIR = path.join(WB_HOME, "projects");
const STATE_DIR = process.env.WORKBUDDY_STATE_DIR || path.join(WB_HOME, "antigravity-workbuddy");
const CBHOME_DIR = process.env.WORKBUDDY_CB_HOME || path.join(STATE_DIR, "cbhome");
const STATUS_FILE = path.join(STATE_DIR, "status.json");
const LAST_CONV_FILE = path.join(STATE_DIR, "last-conv.json");
const FOCUS_CONV_FILE = path.join(STATE_DIR, "active-conv-focus.json");
const GATEWAYS_FILE = path.join(STATE_DIR, "gateways.json");
const TELEMETRY_FILE = path.join(STATE_DIR, "telemetry.jsonl");
const CAPABILITIES_FILE = path.join(STATE_DIR, "live-capabilities.json");
const ISOLATED_AUTH_FILE = process.env.WORKBUDDY_AUTH_FILE_PATH || path.join(CBHOME_DIR, "auth", "workbuddy-gateway.info");
const HTML_PATH = new URL("./index.html", import.meta.url);
const GW_SCRIPT_PATH = fileURLToPath(new URL("../../skills/workbuddy/scripts/wb-gateway.mjs", import.meta.url));
const bindMessageCache = new Map();

const SESSION_ROOTS = [PROJECTS_DIR, path.join(CBHOME_DIR, "projects")];
const MAX_SESSIONS = 300;
const MAX_RETURN_ITEMS = 400;
const MAX_DIFF_BYTES = 131072;
const LAST_CONV_MAX_AGE_MS = Number(process.env.WORKBUDDY_LAST_CONV_TTL_MS || 120000);
const FOCUS_CONV_BIND_TTL_MS = Number(process.env.WORKBUDDY_FOCUS_CONV_TTL_MS || 1800000);

const sessionMetaCache = new Map();
const sessionPathCache = new Map();
const parsedTranscriptCache = new Map();
let cachedOptionsData = null;
let cachedOptionsAt = 0;
let cachedOptionsDbStamp = "";
let cachedDbSessions = null;
let cachedDbStamp = "";
let cachedDbAt = 0;
let cachedLiveAuth = { checkedAt: 0, port: 0, authenticated: null, account: "" };
let liveAuthInFlight = false;

function getDbMtimeStamp() {
  let s = "";
  for (const p of [WB_DB, WB_DB + "-wal", WB_DB + "-shm"]) {
    try {
      const st = fs.statSync(p);
      s += st.mtimeMs + ":" + st.size + "|";
    } catch {
      s += "0|";
    }
  }
  return s;
}

function readHtml() {
  return fs.readFileSync(HTML_PATH, "utf8");
}

function readJson(p, fallback) {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return fallback;
  }
}

function normalizeWsKey(p) {
  if (!p) return "";
  let s = String(p).trim();
  if (s.startsWith("file://")) {
    try {
      s = decodeURIComponent(new URL(s).pathname);
      if (process.platform === "win32" && /^\/[A-Za-z]:/.test(s)) s = s.slice(1);
    } catch {}
  }
  try {
    if (fs.existsSync(s)) s = fs.realpathSync(s);
  } catch {}
  if (process.platform === "win32") {
    return s.replace(/[\\/]+$/, "").replace(/\//g, "\\");
  }
  return s.replace(/\/+$/, "");
}

function formatShortTime(ms) {
  if (!ms || !Number.isFinite(ms)) return "";
  try {
    const d = new Date(ms);
    if (isNaN(d.getTime())) return "";
    const p2 = (n) => (n < 10 ? "0" + n : String(n));
    return p2(d.getMonth() + 1) + "-" + p2(d.getDate()) + " " + p2(d.getHours()) + ":" + p2(d.getMinutes());
  } catch {
    return "";
  }
}

function clampText(text, maxLen) {
  const s = String(text || "").trim();
  if (s.length <= maxLen) return s;
  return s.slice(0, maxLen) + "…";
}

function readStatusStore() {
  const raw = readJson(STATUS_FILE, null);
  if (raw && typeof raw === "object" && raw.schema_version === 2 && raw.runs && typeof raw.runs === "object") {
    return {
      schema_version: 2,
      active_key: String(raw.active_key || ""),
      updated_at: Number(raw.updated_at || 0),
      runs: raw.runs,
    };
  }
  return { schema_version: 2, active_key: "", updated_at: 0, runs: {} };
}

const SLEEP_SAB = new Int32Array(new SharedArrayBuffer(4));
function sleepMsSync(ms) {
  try {
    Atomics.wait(SLEEP_SAB, 0, 0, Math.max(1, ms));
  } catch {}
}

function mutateStatusStore(mutator) {
  const lockPath = STATUS_FILE + ".write.lock";
  fs.mkdirSync(path.dirname(STATUS_FILE), { recursive: true });
  let lockFd = null;
  const rawTimeout = Number(process.env.WORKBUDDY_STATUS_LOCK_TIMEOUT_MS || 3000);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout >= 50 ? rawTimeout : 3000;
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      lockFd = fs.openSync(lockPath, "wx");
      fs.writeSync(lockFd, `${process.pid}\n`);
      break;
    } catch (err) {
      if (err && (err.code === "EEXIST" || err.code === "EACCES")) {
        try {
          const st = fs.statSync(lockPath);
          if (Date.now() - st.mtimeMs > 15000) {
            try { fs.unlinkSync(lockPath); } catch {}
            continue;
          }
        } catch {}
        sleepMsSync(20);
        continue;
      }
      break;
    }
  }
  if (lockFd === null) {
    return { ok: false, locked: true, error: "Timed out acquiring status lock" };
  }
  try {
    const store = readStatusStore();
    if (!store.runs || typeof store.runs !== "object") store.runs = {};
    const outcome = mutator(store);
    if (outcome && outcome.save) {
      const now = Math.floor(Date.now() / 1000);
      const out = {
        schema_version: 2,
        active_key: outcome.activeKey !== undefined ? outcome.activeKey : (store.active_key || ""),
        updated_at: now,
        runs: store.runs,
      };
      const tmp = `${STATUS_FILE}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(out, null, 2), "utf8");
      fs.renameSync(tmp, STATUS_FILE);
    }
    return outcome ? outcome.result : { ok: true };
  } finally {
    if (lockFd !== null) {
      try { fs.closeSync(lockFd); } catch {}
      try { fs.unlinkSync(lockPath); } catch {}
    }
  }
}

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return !!(err && err.code === "EPERM");
  }
}

function resolveEntryPid(_key, entry) {
  if (entry && typeof entry === "object") {
    const rp = Number(entry.runner_pid || 0);
    if (Number.isInteger(rp) && rp > 1) return rp;
  }
  return 0;
}

function isEntryActivelyRunning(key, entry, now) {
  if (!entry || typeof entry !== "object") return false;
  if (entry.status !== "running" && entry.status !== "stopping") return false;
  const pid = resolveEntryPid(key, entry);
  if (pid > 1 && pid !== process.pid && !isProcessAlive(pid)) {
    entry.status = "cancelled";
    entry.runner_pid = null;
    entry.finished_at = now;
    entry.updated_at = now;
    return false;
  }
  return true;
}

function normalizeEntryShape(entry) {
  if (!entry || typeof entry !== "object") return entry;
  const sid = String(entry.session_id || entry.session || "").trim();
  const proj = String(entry.project_name || entry.project || "").trim();
  return Object.assign({}, entry, {
    session_id: sid,
    session: sid,
    project_name: proj,
    project: proj,
  });
}

function writeJsonFileAtomic(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {}
}

function readFocusedConvInfo() {
  const fc = readJson(FOCUS_CONV_FILE, null);
  if (!fc || typeof fc !== "object" || typeof fc.conversationId !== "string" || !fc.conversationId.trim()) {
    return null;
  }
  const convId = fc.conversationId.trim().replace(/^conv-/i, "");
  const convKey = "conv-" + convId;
  return {
    conversationId: convId,
    convKey,
    bound: Boolean(fc.bound),
    workspace: String(fc.workspace || ""),
    sessionId: String(fc.sessionId || ""),
    openConfigAt: Number(fc.openConfigAt || 0),
    updatedAt: Number(fc.updatedAt || 0),
  };
}

function listBoundConversations(store) {
  const runs = (store && store.runs) || {};
  const list = [];
  for (const [key, v] of Object.entries(runs)) {
    if (!key.startsWith("conv-") || !v || typeof v !== "object") continue;
    if (v.status === "exited") continue;
    if (!v.workspace && !v.ws_key) continue;
    list.push({
      key,
      convId: key.replace(/^conv-/i, ""),
      project: String(v.project_name || v.project || path.basename(v.workspace || v.ws_key || "") || key),
      workspace: String(v.workspace || v.ws_key || ""),
      sessionId: String(v.session_id || v.session || ""),
      sessionTitle: String(v.session_title || ""),
      model: String(v.model || ""),
      effort: String(v.effort || ""),
      status: String(v.status || "ready"),
      updatedAt: Number(v.updated_at || v.finished_at || v.started_at || 0),
    });
  }
  list.sort((a, b) => {
    const ra = a.status === "running" ? 1 : 0;
    const rb = b.status === "running" ? 1 : 0;
    if (ra !== rb) return rb - ra;
    return b.updatedAt - a.updatedAt;
  });
  return list;
}

function selectStateFromStore(store, requestedWs, pinnedKey, requestedConv, focusInfo = null) {
  const runs = store.runs || {};
  const entries = Object.entries(runs).filter(([, v]) => v && typeof v === "object");
  const workspaces = entries
    .map(([key, v]) => ({
      key,
      project_name: v.project_name || v.project || path.basename(v.workspace || key) || key,
      workspace: v.workspace || key,
      status: v.status || "ready",
      session_title: v.session_title || "",
      updated_at: v.updated_at || v.finished_at || v.started_at || 0,
    }))
    .sort((a, b) => {
      const ra = a.status === "running" ? 1 : 0;
      const rb = b.status === "running" ? 1 : 0;
      if (ra !== rb) return rb - ra;
      return (b.updated_at || 0) - (a.updated_at || 0);
    });

  if (entries.length === 0) {
    return { state: null, selectedKey: "", matchScope: "none", workspaces: [] };
  }

  if (pinnedKey && runs[pinnedKey]) {
    const e = normalizeEntryShape(runs[pinnedKey]);
    isEntryActivelyRunning(pinnedKey, e, Math.floor(Date.now() / 1000));
    return { state: e, selectedKey: pinnedKey, matchScope: "pinned", workspaces };
  }

  const normReq = normalizeWsKey(requestedWs);
  const normConv = String(requestedConv || "").trim();
  const now = Math.floor(Date.now() / 1000);

  // 严格按当前对话 ID 隔离，绝不串台读取其他 conv-*
  if (normConv) {
    if (runs[normConv] && typeof runs[normConv] === "object") {
      const e = normalizeEntryShape(runs[normConv]);
      isEntryActivelyRunning(normConv, e, now);
      // 若有同 conv_id 的子 run-*（含实时执行态），合并展示
      const childRuns = Object.entries(runs)
        .filter(([k, v]) => k !== normConv && v && typeof v === "object" && String(v.conv_id || "").trim() === normConv)
        .sort((a, b) => {
          const ra = a[1].status === "running" ? 1 : 0;
          const rb = b[1].status === "running" ? 1 : 0;
          if (ra !== rb) return rb - ra;
          return (b[1].updated_at || 0) - (a[1].updated_at || 0);
        });
      let merged = e;
      if (childRuns.length > 0 && e.status !== "exited") {
        const [ck, cv] = childRuns[0];
        const child = normalizeEntryShape(cv);
        isEntryActivelyRunning(ck, child, now);
        if (child.status === "running" || (child.updated_at || 0) >= (e.updated_at || 0)) {
          merged = Object.assign({}, e, {
            status: child.status || e.status,
            mode: child.mode || e.mode,
            workspace: child.workspace || e.workspace,
            session_id: child.session_id || e.session_id,
            session: child.session_id || e.session,
            started_at: child.started_at ?? e.started_at,
            finished_at: child.status === "running" ? null : (child.finished_at ?? e.finished_at),
            duration_s: child.duration_s ?? e.duration_s,
            exit_code: child.exit_code ?? e.exit_code,
            git_status: child.git_status || e.git_status,
            git_diff_stat: child.git_diff_stat || e.git_diff_stat,
            summary_preview: child.summary_preview || e.summary_preview,
            events_file: child.events_file || e.events_file,
            updated_at: Math.max(e.updated_at || 0, child.updated_at || 0),
          });
        }
      }
      return { state: merged, selectedKey: normConv, matchScope: "workspace", workspaces };
    }
    const orphanChildren = Object.entries(runs)
      .filter(([, v]) => v && typeof v === "object" && String(v.conv_id || "").trim() === normConv)
      .sort((a, b) => {
        const ra = a[1].status === "running" ? 1 : 0;
        const rb = b[1].status === "running" ? 1 : 0;
        if (ra !== rb) return rb - ra;
        return (b[1].updated_at || 0) - (a[1].updated_at || 0);
      });
    if (orphanChildren.length > 0) {
      const [ck, cv] = orphanChildren[0];
      const e = normalizeEntryShape(cv);
      isEntryActivelyRunning(ck, e, now);
      return { state: e, selectedKey: ck, matchScope: "workspace", workspaces };
    }
    if (normReq) {
      const nonConvMatched = workspaces.filter((w) => {
        if (w.key.startsWith("conv-")) return false;
        const entry = runs[w.key];
        if (entry && entry.conv_id && String(entry.conv_id).trim() !== normConv) return false;
        const eWs = (entry && entry.ws_key) ? normalizeWsKey(entry.ws_key) : normalizeWsKey(w.workspace);
        return eWs === normReq || normalizeWsKey(w.key) === normReq;
      });
      if (nonConvMatched.length > 0) {
        const best = nonConvMatched[0];
        const e = normalizeEntryShape(runs[best.key]);
        isEntryActivelyRunning(best.key, e, now);
        return { state: e, selectedKey: best.key, matchScope: "workspace", workspaces };
      }
    }
    return { state: null, selectedKey: "", matchScope: "unmatched", workspaces };
  }

  if (normReq) {
    const matched = workspaces.filter((w) => {
      const entry = runs[w.key];
      const eWs = (entry && entry.ws_key) ? normalizeWsKey(entry.ws_key) : normalizeWsKey(w.workspace);
      return eWs === normReq || normalizeWsKey(w.key) === normReq;
    });
    if (matched.length > 0) {
      const best = matched[0];
      const e = normalizeEntryShape(runs[best.key]);
      isEntryActivelyRunning(best.key, e, now);
      return { state: e, selectedKey: best.key, matchScope: "workspace", workspaces };
    }
    return { state: null, selectedKey: "", matchScope: "unmatched", workspaces };
  }

  // 当侧栏从右侧图标直接打开或重载窗口导致 host 未注入 conv 时，
  // 依据 PreInvocation 实时写入的 active-conv-focus.json 自动重连当前聚焦的已绑定对话（A 连 A、B 连 B）；
  // 若当前聚焦的是未绑定普通对话 C，则严格隔离返回 unmatched，绝不把 A/B 泄露到 C！
  if (focusInfo && focusInfo.convKey) {
    const fRun = runs[focusInfo.convKey];
    if (fRun && typeof fRun === "object" && fRun.status !== "exited") {
      const e = normalizeEntryShape(fRun);
      isEntryActivelyRunning(focusInfo.convKey, e, now);
      return { state: e, selectedKey: focusInfo.convKey, matchScope: "focus_conv", workspaces };
    }
    return { state: null, selectedKey: "", matchScope: "unmatched", workspaces };
  }

  // 绝不在缺少 conv / workspace / pinnedKey / focusInfo 时悄悄挂载其他对话
  return { state: null, selectedKey: "", matchScope: "unscoped", workspaces };
}

function readSlice(file, start, length) {
  const fd = fs.openSync(file, "r");
  try {
    const buf = Buffer.alloc(length);
    const n = fs.readSync(fd, buf, 0, length, start);
    return buf.subarray(0, n).toString("utf8");
  } finally {
    fs.closeSync(fd);
  }
}

function scanMeta(text) {
  const out = { cwd: "", title: "", messages: 0, truncated: false };
  let last = "";
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith("{")) continue;
    last = line;
    if (!out.cwd && line.includes('"cwd"')) {
      const m = line.match(/"cwd"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (m) out.cwd = m[1].replace(/\\\\/g, "\\");
    }
    if (line.includes('"type":"message"') || line.includes('"type": "message"')) out.messages++;
    if (!out.title && line.includes("aiTitle")) {
      const m = line.match(/"aiTitle"\s*:\s*"((?:[^"\\]|\\.)*)"/);
      if (m) out.title = m[1].replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
  }
  out.truncated = last.length > 0 && !last.trim().endsWith("}");
  return out;
}

function readSessionMeta(file) {
  try {
    const st = fs.statSync(file);
    const cached = sessionMetaCache.get(file);
    if (cached && cached.size === st.size && cached.mtime === st.mtimeMs) return cached.meta;

    const HEAD = 96 * 1024;
    const head = readSlice(file, 0, Math.min(HEAD, st.size));
    const meta = Object.assign(scanMeta(head), {
      id: path.basename(file, ".jsonl"),
      updatedAt: st.mtimeMs,
      size: st.size,
      partial: st.size > HEAD,
      filePath: file,
    });

    if (!meta.title && st.size > HEAD) {
      const tail = scanMeta(readSlice(file, Math.max(0, st.size - 32 * 1024), 32 * 1024));
      if (tail.title) meta.title = tail.title;
    }

    sessionMetaCache.set(file, { size: st.size, mtime: st.mtimeMs, meta });
    sessionPathCache.set(meta.id, file);
    return meta;
  } catch {
    return null;
  }
}

function listSessions(workspace, all, excludedIdsOverride = null) {
  const excludedIds = excludedIdsOverride instanceof Set ? excludedIdsOverride : readDesktopDbSessions().excludedIds;
  const target = workspace ? normalizeWsKey(workspace).toLowerCase() : "";
  const candidates = [];
  const dirs = [];
  for (const root of SESSION_ROOTS) {
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (d.isDirectory()) dirs.push(path.join(root, d.name));
      }
    } catch {}
  }
  for (const dir of dirs) {
    let files = [];
    try {
      files = fs.readdirSync(dir).filter((f) => f.endsWith(".jsonl"));
    } catch {
      continue;
    }
    for (const f of files) {
      const full = path.join(dir, f);
      try {
        const st = fs.statSync(full);
        candidates.push({ full, dir: path.basename(dir), mtime: st.mtimeMs });
      } catch {}
    }
  }
  candidates.sort((a, b) => b.mtime - a.mtime);
  const seen = new Set();
  const out = [];
  for (const c of candidates) {
    if (out.length >= MAX_SESSIONS) break;
    const meta = readSessionMeta(c.full);
    if (!meta || seen.has(meta.id) || excludedIds.has(meta.id)) continue;
    if (!all && target) {
      const cwd = meta.cwd ? normalizeWsKey(meta.cwd).toLowerCase() : "";
      if (cwd !== target) continue;
    }
    seen.add(meta.id);
    out.push({
      id: meta.id,
      title: meta.title || "(未命名)",
      cwd: meta.cwd,
      messages: meta.messages,
      partial: !!meta.partial,
      updatedAt: meta.updatedAt,
      time: formatShortTime(meta.updatedAt),
      projectId: c.dir,
    });
  }
  return out;
}

function findSessionFile(sessionId) {
  if (!sessionId) return null;
  const cached = sessionPathCache.get(sessionId);
  if (cached && fs.existsSync(cached)) return cached;
  const targetName = sessionId + ".jsonl";
  for (const root of SESSION_ROOTS) {
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const candidate = path.join(root, d.name, targetName);
        if (fs.existsSync(candidate)) {
          sessionPathCache.set(sessionId, candidate);
          return candidate;
        }
      }
    } catch {}
  }
  return null;
}

function readSuggestedModels(dbRows = null) {
  const seen = new Set();
  const list = [];
  const add = (slug, name, source) => {
    const s = String(slug || "").trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    list.push({ slug: s, name: String(name || s).trim(), source });
  };

  // 1) 实时 ACP 能力缓存（优先级最高）
  try {
    const cap = readJson(CAPABILITIES_FILE, null);
    if (cap && Array.isArray(cap.availableModels)) {
      for (const m of cap.availableModels) {
        if (typeof m === "string") add(m, m, "live");
        else if (m && m.slug) add(m.slug, m.name || m.slug, "live");
      }
    }
  } catch {}

  // 2) 插件内置建议基线 models.json
  try {
    const fallbackPath = new URL("../../skills/workbuddy/resources/models.json", import.meta.url);
    const fallback = JSON.parse(fs.readFileSync(fallbackPath, "utf8"));
    if (Array.isArray(fallback.models)) {
      for (const m of fallback.models) add(m, m, "builtin");
    }
  } catch {}

  // 3) workbuddy.db 历史中真实使用过的模型
  if (Array.isArray(dbRows)) {
    for (const r of dbRows) {
      if (r && r.model) add(r.model, r.model, "db");
    }
  }

  // 4) 用户 ~/.workbuddy/models.json 本地自定义模型
  try {
    const customPath = path.join(WB_HOME, "models.json");
    if (fs.existsSync(customPath)) {
      const custom = JSON.parse(fs.readFileSync(customPath, "utf8"));
      if (Array.isArray(custom)) {
        for (const m of custom) {
          const id = String((m && m.id) || "").trim();
          if (!id) continue;
          const slug = id.startsWith("custom-local:") ? id : ("custom-local:" + id);
          add(slug, (m && m.name) || slug, "custom");
        }
      }
    }
  } catch {}

  return list;
}

function isNoiseOrProbeSession(title, cwd) {
  const t = String(title || "").trim();
  if (t.startsWith("You are the Principal Software E")) return true;
  if (/^只回答一个词[：:\s]*ok$/i.test(t)) return true;
  const c = String(cwd || "").replace(/\\/g, "/").toLowerCase();
  if (
    c &&
    (c.includes("/appdata/local/temp/") ||
      c.includes("/.workbuddy/antigravity-workbuddy") ||
      c === "/tmp" ||
      c.startsWith("/tmp/") ||
      c.startsWith("/private/tmp/") ||
      c.startsWith("/var/folders/") ||
      c.startsWith("/private/var/folders/"))
  ) return true;
  return false;
}

function isPlaygroundTimestampDir(normCwd) {
  return /[\\/]\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}([\\/]|$)/.test(String(normCwd || ""));
}

function resolvePlaygroundRootDir() {
  if (process.env.WORKBUDDY_PLAYGROUND_DIR && String(process.env.WORKBUDDY_PLAYGROUND_DIR).trim()) {
    return path.resolve(String(process.env.WORKBUDDY_PLAYGROUND_DIR).trim());
  }
  if (fs.existsSync(WB_DB)) {
    const DatabaseSync = getDatabaseSync();
    if (DatabaseSync) {
      let db = null;
      try {
        db = new DatabaseSync(WB_DB, { readOnly: true });
        const rows = db.prepare(`
          SELECT cwd FROM sessions
          WHERE COALESCE(is_playground, 0) = 1
            AND deleted_at IS NULL
            AND COALESCE(is_background_automation, 0) = 0
            AND cwd IS NOT NULL AND cwd != ''
          ORDER BY COALESCE(created_at, updated_at, 0) DESC
          LIMIT 20
        `).all();
        for (const r of rows) {
          const raw = String(r.cwd || "").trim().replace(/[\\/]+$/, "");
          if (!/[\\/]\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(raw)) continue;
          const parent = path.dirname(raw);
          if (parent && fs.existsSync(parent)) return parent;
        }
      } catch {} finally {
        try { if (db) db.close(); } catch {}
      }
    }
  }
  return path.join(os.homedir(), "WorkBuddy");
}

function createPlaygroundWorkspaceDir() {
  const root = resolvePlaygroundRootDir();
  fs.mkdirSync(root, { recursive: true });
  const pad2 = (n) => (n < 10 ? "0" + n : String(n));
  let ts = Date.now();
  for (let i = 0; i < 60; i++) {
    const d = new Date(ts);
    const stamp = `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}-${pad2(d.getHours())}-${pad2(d.getMinutes())}-${pad2(d.getSeconds())}`;
    const candidate = path.join(root, stamp);
    if (!fs.existsSync(candidate)) {
      fs.mkdirSync(candidate, { recursive: true });
      return normalizeWsKey(candidate);
    }
    ts += 1000;
  }
  const fallback = path.join(root, `2099-01-01-00-00-${pad2(process.pid % 60)}`);
  fs.mkdirSync(fallback, { recursive: true });
  return normalizeWsKey(fallback);
}

function readDesktopDbSessions(forceFresh = false) {
  if (!fs.existsSync(WB_DB)) return { rows: [], excludedIds: new Set() };
  const stamp = getDbMtimeStamp();
  const now = Date.now();
  if (!forceFresh && cachedDbSessions && cachedDbStamp === stamp && now - cachedDbAt < 4000) {
    return cachedDbSessions;
  }

  const DatabaseSync = getDatabaseSync();
  if (DatabaseSync) {
    let db = null;
    try {
      db = new DatabaseSync(WB_DB, { readOnly: true });
      const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((r) => String(r.name)));
      const modelSel = cols.has("model") ? "COALESCE(model, '')" : "''";
      const thoughtSel = cols.has("thought_level") ? "COALESCE(thought_level, '')" : "''";
      const ctxSel = cols.has("context_window") ? "COALESCE(context_window, 0)" : "0";
      const activeRows = db.prepare(`
        SELECT id, COALESCE(cwd, '') AS cwd,
               COALESCE(NULLIF(custom_title, ''), NULLIF(title, ''), '') AS title,
               COALESCE(is_playground, 0) AS is_playground,
               COALESCE(last_activity_at, updated_at, created_at, 0) AS updated_at,
               ${modelSel} AS model,
               ${thoughtSel} AS thought_level,
               ${ctxSel} AS context_window
        FROM sessions
        WHERE deleted_at IS NULL
          AND LOWER(COALESCE(status, '')) != 'archived'
          AND COALESCE(is_background_automation, 0) = 0
        ORDER BY COALESCE(last_activity_at, updated_at, created_at, 0) DESC
        LIMIT 400
      `).all();
      const exclRows = db.prepare(`
        SELECT id FROM sessions
        WHERE deleted_at IS NOT NULL
           OR LOWER(COALESCE(status, '')) = 'archived'
           OR COALESCE(is_background_automation, 0) = 1
      `).all();
      const result = {
        rows: activeRows.map((r) => ({
          id: String(r.id),
          cwd: String(r.cwd || ""),
          title: String(r.title || ""),
          isPlayground: Boolean(r.is_playground),
          updatedAt: Number(r.updated_at || 0),
          model: String(r.model || ""),
          effort: String(r.thought_level || ""),
          contextWindow: Number(r.context_window || 0) || 0,
        })),
        excludedIds: new Set(exclRows.map((r) => String(r.id))),
      };
      cachedDbSessions = result;
      cachedDbStamp = stamp;
      cachedDbAt = now;
      return result;
    } catch {
      // fallback to python sqlite3
    } finally {
      try { if (db) db.close(); } catch {}
    }
  }

  const pyCode = [
    "import json, os, sqlite3, sys",
    "db = sys.argv[1]",
    "try:",
    "  conn = sqlite3.connect(f'file:{db}?mode=ro', uri=True)",
    "  conn.execute('SELECT 1 FROM sqlite_master LIMIT 1').fetchone()",
    "except Exception:",
    "  conn = sqlite3.connect(f'file:{db}?mode=ro&immutable=1', uri=True)",
    "cur = conn.cursor()",
    "cols = {r[1] for r in cur.execute('PRAGMA table_info(sessions)').fetchall()}",
    "msel = \"COALESCE(model, '')\" if 'model' in cols else \"''\"",
    "tsel = \"COALESCE(thought_level, '')\" if 'thought_level' in cols else \"''\"",
    "csel = \"COALESCE(context_window, 0)\" if 'context_window' in cols else \"0\"",
    "rows = cur.execute(f\"SELECT id, COALESCE(cwd, ''), COALESCE(NULLIF(custom_title, ''), NULLIF(title, ''), ''), COALESCE(is_playground, 0), COALESCE(last_activity_at, updated_at, created_at, 0), {msel}, {tsel}, {csel} FROM sessions WHERE deleted_at IS NULL AND LOWER(COALESCE(status, '')) != 'archived' AND COALESCE(is_background_automation, 0) = 0 ORDER BY COALESCE(last_activity_at, updated_at, created_at, 0) DESC LIMIT 400\").fetchall()",
    "excl = cur.execute(\"SELECT id FROM sessions WHERE deleted_at IS NOT NULL OR LOWER(COALESCE(status, '')) = 'archived' OR COALESCE(is_background_automation, 0) = 1\").fetchall()",
    "conn.close()",
    "print(json.dumps({'rows': [{'id': r[0], 'cwd': r[1], 'title': r[2], 'isPlayground': bool(r[3]), 'updatedAt': int(r[4] or 0), 'model': r[5] or '', 'effort': r[6] or '', 'contextWindow': int(r[7] or 0)} for r in rows], 'excluded': [r[0] for r in excl]}, ensure_ascii=False))",
  ].join("\n");
  for (const pyBin of (process.platform === "win32" ? ["python", "python3"] : ["python3", "/usr/bin/python3"])) {
    try {
      const out = execFileSync(pyBin, ["-c", pyCode, WB_DB], { encoding: "utf8", timeout: 3000, windowsHide: true, cwd: os.homedir() });
      const obj = JSON.parse(out.trim() || "{}");
      if (obj && Array.isArray(obj.rows)) {
        const result = { rows: obj.rows, excludedIds: new Set(Array.isArray(obj.excluded) ? obj.excluded : []) };
        cachedDbSessions = result;
        cachedDbStamp = stamp;
        cachedDbAt = now;
        return result;
      }
    } catch {}
  }
  return { rows: [], excludedIds: new Set() };
}

function readPickerOptions(forceFresh = false) {
  const now = Date.now();
  const dbStamp = getDbMtimeStamp();
  if (!forceFresh && cachedOptionsData && cachedOptionsDbStamp === dbStamp && now - cachedOptionsAt < 4000) {
    return cachedOptionsData;
  }
  const { rows: dbRows, excludedIds } = readDesktopDbSessions(forceFresh);
  const models = readSuggestedModels(dbRows);
  const efforts = ["disabled", "minimal", "low", "medium", "high", "xhigh", "max", "enabled"];
  const jsonlSessions = listSessions("", true, excludedIds);

  const merged = [];
  const seenIds = new Set();
  for (const r of dbRows) {
    if (!r || !r.id || seenIds.has(r.id)) continue;
    seenIds.add(r.id);
    merged.push({
      id: String(r.id),
      title: String(r.title || "").trim(),
      cwd: String(r.cwd || ""),
      isPlayground: Boolean(r.isPlayground),
      updatedAt: Number(r.updatedAt || 0),
      time: formatShortTime(Number(r.updatedAt || 0)),
      model: String(r.model || ""),
      effort: String(r.effort || ""),
      contextWindow: Number(r.contextWindow || 0) || 0,
    });
  }
  for (const s of jsonlSessions) {
    if (!s || !s.id || seenIds.has(s.id) || excludedIds.has(s.id)) continue;
    seenIds.add(s.id);
    merged.push({
      id: s.id,
      title: String(s.title || "").trim(),
      cwd: s.cwd || "",
      isPlayground: isPlaygroundTimestampDir(normalizeWsKey(s.cwd || "")),
      updatedAt: Number(s.updatedAt || 0),
      time: s.time || formatShortTime(Number(s.updatedAt || 0)),
      messages: s.messages,
      partial: s.partial,
      model: "",
      effort: "",
      contextWindow: 0,
    });
  }
  merged.sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0));

  const homeNorm = normalizeWsKey(os.homedir()).toLowerCase();
  const projMap = new Map();
  const unassigned = [];

  for (const s of merged) {
    const title = String(s.title || "").trim();
    if (isNoiseOrProbeSession(title, s.cwd)) continue;
    const normCwd = s.cwd ? normalizeWsKey(s.cwd) : "";
    const lowCwd = normCwd.toLowerCase();
    const isRootOrHome = !normCwd || normCwd === "\\" || normCwd === "/" || /^[A-Za-z]:\\?$/.test(normCwd) || lowCwd === homeNorm;
    if (s.isPlayground || isRootOrHome || isPlaygroundTimestampDir(normCwd)) {
      if (unassigned.length < 250) {
        unassigned.push({
          id: s.id,
          title: title || "(未命名任务)",
          cwd: normCwd || s.cwd || "",
          time: s.time,
          messages: s.messages,
          partial: s.partial,
          model: s.model || "",
          effort: s.effort || "",
          contextWindow: s.contextWindow || 0,
        });
      }
      continue;
    }
    if (!projMap.has(lowCwd)) {
      projMap.set(lowCwd, {
        name: path.basename(normCwd) || normCwd,
        path: normCwd,
        latest: s.updatedAt || 0,
        sessions: [],
      });
    }
    const g = projMap.get(lowCwd);
    if ((s.updatedAt || 0) > g.latest) g.latest = s.updatedAt || 0;
    g.sessions.push({
      id: s.id,
      title: title || s.id.slice(0, 12),
      cwd: normCwd,
      time: s.time,
      messages: s.messages,
      partial: s.partial,
      model: s.model || "",
      effort: s.effort || "",
      contextWindow: s.contextWindow || 0,
    });
  }

  const projects = Array.from(projMap.values())
    .sort((a, b) => (b.latest || 0) - (a.latest || 0))
    .map(({ name, path: pPath, sessions: pSessions }) => ({ name, path: pPath, sessions: pSessions }));

  const cap = readJson(CAPABILITIES_FILE, null);
  cachedOptionsData = {
    ok: true,
    defaults: { model: (cap && cap.currentModelId) || "", effort: "" },
    models,
    efforts,
    contextWindows: [200000, 300000, 1000000],
    projects,
    unassigned,
    playgroundRoot: resolvePlaygroundRootDir(),
  };
  cachedOptionsAt = now;
  cachedOptionsDbStamp = dbStamp;
  return cachedOptionsData;
}

function extractAttachmentsAndStripWrapper(rawText, blocks) {
  const attachments = [];
  const seenAtt = new Set();
  const pushAtt = (label, attPath, icon) => {
    const key = (attPath || label).toLowerCase();
    if (!key || seenAtt.has(key)) return;
    seenAtt.add(key);
    attachments.push({ label: label || path.basename(attPath), path: attPath || label, icon: icon || "📎" });
  };

  let txt = String(rawText || "").trim();
  for (const m of txt.matchAll(/<image_local_path>([\s\S]*?)<\/image_local_path>/gi)) {
    const p = String(m[1] || "").trim();
    if (p) pushAtt(path.basename(p) || "图片附件", p, "🖼");
  }
  if (Array.isArray(blocks)) {
    let imgIdx = 0;
    for (const b of blocks) {
      if (!b || typeof b !== "object") continue;
      if (b.type === "input_image" || b.type === "image") {
        imgIdx++;
        const p = String(b.path || b.localPath || b.file_path || "").trim();
        if (p) pushAtt(path.basename(p), p, "🖼");
        else pushAtt(`图片 #${imgIdx}`, "", "🖼");
      }
    }
  }

  if (txt.includes("<system-reminder")) {
    txt = txt.replace(/<system-reminder\b[^>]*(?:\/>\s*|>[\s\S]*?<\/system-reminder>\s*)/gi, "").trim();
  }
  const uqMatches = [...txt.matchAll(/<user_query>([\s\S]*?)<\/user_query>/gi)];
  if (uqMatches.length > 0) {
    txt = uqMatches.map((m) => String(m[1] || "").trim()).filter(Boolean).join("\n").trim();
  }
  txt = txt.replace(/<image_local_path>[\s\S]*?<\/image_local_path>/gi, "").trim();
  if (txt.startsWith("You are the Principal Software Engineer")) {
    const marker = "\nSpecification follows:\n---";
    const idx = txt.indexOf(marker);
    if (idx >= 0) txt = txt.slice(idx + marker.length).trim();
  }
  const curMarker = "\n---\n当前任务：\n";
  const curIdx = txt.indexOf(curMarker);
  if (curIdx >= 0) txt = txt.slice(curIdx + curMarker.length).trim();

  return { text: txt, attachments };
}

function safeJsonParseObj(val) {
  if (!val) return {};
  if (typeof val === "object") return val;
  try {
    const parsed = JSON.parse(String(val));
    return parsed && typeof parsed === "object" ? parsed : {};
  } catch {
    return {};
  }
}

function classifyToolCall(name, argsObj, displayText, ts, id) {
  const n = String(name || "tool");
  const cmdVal = argsObj.command || argsObj.CommandLine || argsObj.cmd || "";
  const fileVal = argsObj.file_path || argsObj.path || argsObj.TargetFile || argsObj.filePath || "";
  const patternVal = argsObj.pattern || argsObj.query || argsObj.url || "";

  if (/^(?:bash|shell|exec|terminal|command|run_command|runcommand|powershell|execute_command)$/i.test(n) || (cmdVal && /bash|shell|exec|command|terminal/i.test(n))) {
    return {
      id,
      kind: "command",
      name: n,
      cmd: clampText(cmdVal || displayText || n, 240),
      status: "completed",
      output: "",
      ts,
    };
  }
  if (/^(?:edit|write|multiedit|write_file|edit_file|replace_file_content|multi_replace_file_content|patch|apply_patch|create_file|delete_file|notebookedit)$/i.test(n) || (/edit|write|patch|create|delete/i.test(n) && fileVal)) {
    return {
      id,
      kind: "file",
      name: n,
      op: /delete|remove/i.test(n) ? "delete" : (/write|create/i.test(n) ? "write" : "edit"),
      filePath: String(fileVal || displayText || ""),
      summary: clampText(fileVal || displayText || n, 240),
      status: "completed",
      output: "",
      ts,
    };
  }
  const isRead = /^(?:read|read_file|view_file|cat|glob|grep|find|search|ls|list_dir|grep_search)$/i.test(n);
  return {
    id,
    kind: "tool",
    name: n,
    category: isRead ? "inspect" : (/^mcp__|web|fetch|search/i.test(n) ? "web" : "tool"),
    filePath: fileVal ? String(fileVal) : "",
    detail: clampText(displayText || fileVal || patternVal || "", 200),
    status: "completed",
    output: "",
    ts,
  };
}

function extractToolResultSummary(obj) {
  const pd = obj && obj.providerData && typeof obj.providerData === "object" ? obj.providerData : null;
  const tr = pd && pd.toolResult && typeof pd.toolResult === "object" ? pd.toolResult : null;
  const title = tr && typeof tr.title === "string" ? tr.title.trim() : "";
  let body = "";
  if (tr && tr.content !== undefined) {
    if (typeof tr.content === "string") body = tr.content;
    else if (Array.isArray(tr.content)) {
      body = tr.content
        .map((c) => (typeof c === "string" ? c : (c && typeof c.text === "string" ? c.text : "")))
        .filter(Boolean)
        .join("\n");
    } else if (tr.content && typeof tr.content === "object") {
      body = tr.content.text || tr.content.stdout || tr.content.stderr || "";
    }
  }
  if (!body && typeof obj.output === "string" && obj.output !== "[object Object]") {
    body = obj.output;
  } else if (!body && obj.output && typeof obj.output === "object") {
    body = obj.output.text || obj.output.stdout || obj.output.stderr || "";
  }
  const combined = title && body ? `${title}\n${body}` : (title || body);
  return {
    title,
    output: clampText(combined, 600),
  };
}

function parseWorkBuddyJsonl(filePath, fullMode = false) {
  let stat;
  try {
    stat = fs.statSync(filePath);
  } catch {
    return null;
  }
  const cacheKey = fullMode ? (filePath + "::full") : filePath;
  const cached = parsedTranscriptCache.get(cacheKey);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached;
  }

  let raw = "";
  try {
    raw = fs.readFileSync(filePath, "utf8");
  } catch {
    return null;
  }

  const items = [];
  const callById = new Map();
  const pendingReqCredits = new Map();
  let orphanCredit = 0;

  for (const line of raw.split(/\r?\n/)) {
    if (!line || !line.startsWith("{")) continue;
    let obj;
    try { obj = JSON.parse(line); } catch { continue; }
    const ts = obj.timestamp || obj.ts || "";
    const pd = obj.providerData && typeof obj.providerData === "object" ? obj.providerData : null;
    const reqId = String((pd && pd.conversationRequestId) || "").trim();
    const rawCredit = Number((pd && pd.rawUsage && pd.rawUsage.credit) ?? (pd && pd.usage && pd.usage.credit) ?? obj.credit ?? 0);

    // 关键修复：WorkBuddy 5.13+ 的 function_call / reasoning / message 中间步都携带 rawUsage.credit，
    // 必须按 conversationRequestId 跨行累加，单条回复消耗积分才能与桌面端完全对齐。
    if (Number.isFinite(rawCredit) && rawCredit > 0) {
      if (reqId) {
        pendingReqCredits.set(reqId, Math.round(((pendingReqCredits.get(reqId) || 0) + rawCredit) * 100) / 100);
      } else {
        orphanCredit = Math.round((orphanCredit + rawCredit) * 100) / 100;
      }
    }

    if (obj.type === "reasoning") {
      const blocks = Array.isArray(obj.rawContent) && obj.rawContent.length > 0
        ? obj.rawContent
        : (Array.isArray(obj.content) ? obj.content : []);
      const rText = blocks
        .map((b) => (typeof b === "string" ? b : (b && typeof b.text === "string" ? b.text : "")))
        .filter(Boolean)
        .join("\n")
        .trim();
      if (rText) {
        items.push({
          id: obj.id || ("rsn-" + items.length),
          kind: "reasoning",
          text: clampText(rText, 2400),
          ts,
        });
      }
      continue;
    }

    if (obj.type === "function_call") {
      const argsObj = safeJsonParseObj(obj.arguments || obj.input);
      const displayText = String((pd && pd.argumentsDisplayText) || "").trim();
      const item = classifyToolCall(obj.name || obj.toolName || "tool", argsObj, displayText, ts, obj.callId || obj.id || ("fc-" + items.length));
      items.push(item);
      if (obj.callId) callById.set(String(obj.callId), item);
      continue;
    }

    if (obj.type === "function_call_result") {
      const cid = String(obj.callId || obj.toolCallId || "");
      const tr = pd && pd.toolResult && typeof pd.toolResult === "object" ? pd.toolResult : null;
      const failed = String(obj.status || "").toLowerCase() === "failed" ||
        String(obj.status || "").toLowerCase() === "error" ||
        obj.isError === true || obj.is_error === true ||
        Boolean(tr && (tr.isError === true || tr.is_error === true || (typeof tr.exitCode === "number" && tr.exitCode !== 0)));
      const resInfo = extractToolResultSummary(obj);
      const target = cid ? callById.get(cid) : null;
      if (target) {
        target.status = failed ? "failed" : "completed";
        if (resInfo.title) target.resultTitle = clampText(resInfo.title, 120);
        if (resInfo.output) target.output = resInfo.output;
      }
      continue;
    }

    if (obj.type === "message") {
      const role = obj.role || (obj.message && obj.message.role) || "";
      const msgModel = String((pd && (pd.requestModelName || pd.model)) || obj.model || "").trim();
      const blocks = Array.isArray(obj.content)
        ? obj.content
        : (obj.message && Array.isArray(obj.message.content) ? obj.message.content : (typeof obj.content === "string" ? [obj.content] : []));
      const textParts = [];
      for (const b of blocks) {
        if (!b) continue;
        if (typeof b === "string") {
          textParts.push(b);
        } else if ((b.type === "text" || b.type === "input_text" || b.type === "output_text") && typeof b.text === "string") {
          textParts.push(b.text);
        } else if (typeof b.text === "string" && !b.type) {
          textParts.push(b.text);
        } else if (b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim()) {
          items.push({ id: "thk-" + items.length, kind: "reasoning", text: clampText(b.thinking, 2400), ts });
        } else if (b.type === "tool_use") {
          const item = classifyToolCall(b.name || "tool", safeJsonParseObj(b.input), "", ts, b.id || ("op-" + items.length));
          items.push(item);
          if (b.id) callById.set(String(b.id), item);
        }
      }
      const joined = textParts.join("\n").trim();
      if (role === "user") {
        const parsedUser = extractAttachmentsAndStripWrapper(joined, blocks);
        if (parsedUser.text || parsedUser.attachments.length > 0) {
          const uEntry = {
            id: obj.id || ("msg-" + items.length),
            kind: "user",
            text: parsedUser.text || "（仅图片/附件）",
            ts,
          };
          if (parsedUser.attachments.length > 0) uEntry.attachments = parsedUser.attachments;
          items.push(uEntry);
        }
      } else if (role === "assistant" && joined) {
        const entry = {
          id: obj.id || ("msg-" + items.length),
          kind: "assistant",
          text: joined,
          ts,
        };
        let turnCredit = 0;
        if (reqId && pendingReqCredits.has(reqId)) {
          turnCredit = pendingReqCredits.get(reqId);
          pendingReqCredits.delete(reqId);
        } else if (orphanCredit > 0) {
          turnCredit = orphanCredit;
          orphanCredit = 0;
        }
        if (turnCredit > 0) entry.credit = turnCredit;
        if (msgModel) entry.model = msgModel;
        items.push(entry);
      }
      continue;
    }

    if (obj.type === "tool_call") {
      const item = classifyToolCall(obj.name || obj.toolName || "tool", safeJsonParseObj(obj.arguments || obj.input), "", ts, obj.callId || ("op-" + items.length));
      items.push(item);
    }
  }

  const totalCount = items.length;
  const dialogueCount = items.filter((it) => it.kind === "user" || it.kind === "assistant").length;
  const truncated = !fullMode && items.length > MAX_RETURN_ITEMS;
  const finalItems = truncated ? items.slice(-MAX_RETURN_ITEMS) : items;

  const out = {
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    totalCount,
    dialogueCount,
    truncated,
    items: finalItems,
  };
  parsedTranscriptCache.set(cacheKey, out);
  if (parsedTranscriptCache.size > 24) {
    const oldest = parsedTranscriptCache.keys().next().value;
    parsedTranscriptCache.delete(oldest);
  }
  return out;
}

function parseLiveEventsFile(eventsFile) {
  if (!eventsFile || !fs.existsSync(eventsFile)) return null;
  let raw = "";
  try { raw = fs.readFileSync(eventsFile, "utf8"); } catch { return null; }
  const items = [];
  let sessionId = "";
  let liveStep = "";
  let liveAssistantChunks = [];
  let liveThoughtChunks = [];
  let liveAssistantTs = "";
  const toolById = new Map();

  for (const line of raw.split(/\r?\n/)) {
    if (!line || !line.startsWith("{")) continue;
    let row;
    try { row = JSON.parse(line); } catch { continue; }
    const ts = row.ts || "";
    let d = row.data;
    if (typeof d === "string") {
      try { d = JSON.parse(d); } catch { continue; }
    }
    if (!d || typeof d !== "object") continue;
    if (d.agent && typeof d.agent.sessionId === "string" && d.agent.sessionId) sessionId = d.agent.sessionId;
    if (typeof d.sessionId === "string" && d.sessionId) sessionId = d.sessionId;
    if (d.params && typeof d.params.sessionId === "string" && d.params.sessionId) sessionId = d.params.sessionId;
    if (d.result && typeof d.result.sessionId === "string" && d.result.sessionId) sessionId = d.result.sessionId;

    if (d.content && typeof d.content.markdown === "string" && d.content.markdown.trim()) {
      liveAssistantChunks = [];
      items.push({ id: "ev-" + items.length, kind: "assistant", text: d.content.markdown.trim(), ts });
      liveStep = "";
      continue;
    }
    const update = (d.params && d.params.update) || d.update;
    if (update && typeof update === "object") {
      const kind = update.sessionUpdate || update.type;
      if (kind === "tool_call" || update.toolCall) {
        const callId = String(update.toolCallId || (update.toolCall && update.toolCall.id) || "");
        const tName = String((update.toolCall && update.toolCall.name) || update.title || update.name || "tool");
        liveStep = "WorkBuddy 正在调用：" + tName;
        if (!callId || !toolById.has(callId)) {
          const item = classifyToolCall(tName, safeJsonParseObj((update.toolCall && update.toolCall.arguments) || update.rawInput), String(update.title || ""), ts, callId || ("ev-" + items.length));
          items.push(item);
          if (callId) toolById.set(callId, item);
        }
      } else if (kind === "tool_call_update") {
        const callId = String(update.toolCallId || "");
        const target = callId ? toolById.get(callId) : null;
        if (target) {
          if (update.status === "failed" || update.status === "error") target.status = "failed";
          else if (update.status === "completed") target.status = "completed";
        }
      } else if (kind === "agent_thought_chunk" || kind === "agent_thought") {
        const t = (update.content && update.content.text) || update.text || "";
        if (t) liveThoughtChunks.push(String(t));
        liveStep = "WorkBuddy 正在思考规划…";
      } else if (kind === "agent_message_chunk" || (update.content && update.content.text)) {
        const txt = (update.content && update.content.text) || update.text || "";
        if (txt) {
          liveAssistantChunks.push(String(txt));
          liveAssistantTs = ts;
        }
        liveStep = "WorkBuddy 正在输出回复…";
      }
    }
  }
  const liveThoughtText = liveThoughtChunks.join("").trim();
  if (liveThoughtText) {
    items.push({ id: "ev-live-thought", kind: "reasoning", text: clampText(liveThoughtText, 2400), ts: liveAssistantTs || Date.now() });
  }
  const liveAssistantText = liveAssistantChunks.join("").trim();
  if (liveAssistantText) {
    items.push({ id: "ev-live-assistant", kind: "assistant", text: liveAssistantText, ts: liveAssistantTs });
  }
  return { sessionId, liveStep, liveAssistantText, items: items.slice(-MAX_RETURN_ITEMS) };
}

function buildTranscript(state, fullMode = false) {
  if (!state || state.status === "exited") {
    return { sessionId: "", source: "none", totalCount: 0, dialogueCount: 0, truncated: false, liveStep: "", items: [] };
  }
  let sessionId = String(state.session_id || state.session || "").trim();
  let liveStep = "";
  let liveEvents = null;

  if (state.events_file) {
    liveEvents = parseLiveEventsFile(state.events_file);
    if (liveEvents) {
      if (!sessionId && liveEvents.sessionId) sessionId = liveEvents.sessionId;
      if (state.status === "running" && liveEvents.liveStep) liveStep = liveEvents.liveStep;
    }
  }

  if (sessionId) {
    const file = findSessionFile(sessionId);
    if (file) {
      const parsed = parseWorkBuddyJsonl(file, fullMode);
      if (parsed && parsed.items.length > 0) {
        const outItems = parsed.items.slice();
        if (state.status === "running" && liveEvents && liveEvents.liveAssistantText) {
          const last = outItems[outItems.length - 1];
          if (!last || last.kind !== "assistant" || last.text !== liveEvents.liveAssistantText) {
            outItems.push({ id: "live-stream", kind: "assistant", text: liveEvents.liveAssistantText, ts: Date.now() });
          }
        }
        return {
          sessionId,
          source: "jsonl",
          totalCount: parsed.totalCount,
          dialogueCount: outItems.filter((i) => i.kind === "user" || i.kind === "assistant").length,
          truncated: parsed.truncated,
          liveStep: liveStep || (state.status === "running" ? "WorkBuddy 正在执行中…" : ""),
          items: outItems,
        };
      }
    }
  }

  if (liveEvents && liveEvents.items.length > 0) {
    return {
      sessionId,
      source: "events",
      totalCount: liveEvents.items.length,
      dialogueCount: liveEvents.items.filter((i) => i.kind === "user" || i.kind === "assistant").length,
      truncated: false,
      liveStep: liveStep || (state.status === "running" ? "WorkBuddy 正在执行中…" : ""),
      items: liveEvents.items,
    };
  }

  if (state.summary_preview && state.summary_preview !== "AUTH_REQUIRED" && state.summary_preview !== "WRITER_OCCUPIED") {
    return {
      sessionId,
      source: "preview",
      totalCount: 1,
      dialogueCount: 1,
      truncated: false,
      liveStep: state.status === "running" ? (liveStep || "WorkBuddy 正在执行中…") : "",
      items: [{ id: "prev-0", kind: "assistant", text: String(state.summary_preview), ts: (state.updated_at || 0) * 1000 }],
    };
  }

  return {
    sessionId,
    source: sessionId ? "missing_local" : "none",
    totalCount: 0,
    dialogueCount: 0,
    truncated: false,
    liveStep: state.status === "running" ? (liveStep || "WorkBuddy 正在启动网关并读取工作区…") : "",
    items: [],
  };
}

function readGatewayCache() {
  return readJson(GATEWAYS_FILE, {});
}

function listAliveGateways() {
  return Object.values(readGatewayCache()).filter((g) => g && isProcessAlive(Number(g.pid)));
}

function checkIsolatedAuthFile() {
  try {
    if (!ISOLATED_AUTH_FILE || !fs.existsSync(ISOLATED_AUTH_FILE)) {
      return { valid: false, exists: false, account: "" };
    }
    if (fs.existsSync(ISOLATED_AUTH_FILE + ".logout")) {
      return { valid: false, exists: true, account: "" };
    }
    const st = fs.statSync(ISOLATED_AUTH_FILE);
    if (!st.isFile() || st.size < 20) return { valid: false, exists: true, account: "" };
    const obj = JSON.parse(fs.readFileSync(ISOLATED_AUTH_FILE, "utf8"));
    if (!obj || typeof obj !== "object") return { valid: false, exists: true, account: "" };
    const flat = JSON.stringify(obj);
    const hasCred = Boolean(
      obj.accessToken || obj.refreshToken || obj.token || obj.auth || obj.account || obj.userId ||
      /"(?:accessToken|refreshToken|token|userId|userName)"\s*:/i.test(flat)
    );
    const account = String(
      (obj.account && (obj.account.userName || obj.account.label || obj.account.userId)) ||
      obj.userName || obj.userId || ""
    ).trim();
    return { valid: hasCred, exists: true, account };
  } catch {
    return { valid: false, exists: fs.existsSync(ISOLATED_AUTH_FILE), account: "" };
  }
}

function refreshLiveGatewayAuthInBackground(gw) {
  if (!gw || !gw.port || !gw.password || liveAuthInFlight) return;
  const now = Date.now();
  if (cachedLiveAuth.port === Number(gw.port) && now - cachedLiveAuth.checkedAt < 8000) return;
  liveAuthInFlight = true;
  queryLocalGatewayJson(gw.port, gw.password, "/api/v1/auth/account/status", 1200)
    .then((res) => {
      const data = res && res.data;
      cachedLiveAuth = {
        checkedAt: Date.now(),
        port: Number(gw.port),
        authenticated: data ? Boolean(data.authenticated) : null,
        account: String((data && data.account && (data.account.userName || data.account.userId)) || ""),
      };
    })
    .catch(() => {})
    .finally(() => {
      liveAuthInFlight = false;
    });
}

function checkWorkBuddyAuth(state) {
  const gateways = listAliveGateways();
  const authFailed = Boolean(state && state.auth_required);
  const iso = checkIsolatedAuthFile();

  if (gateways.length > 0) {
    gateways.sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0));
    refreshLiveGatewayAuthInBackground(gateways[0]);
  } else {
    cachedLiveAuth = { checkedAt: 0, port: 0, authenticated: null, account: "" };
  }

  const liveMatch = gateways.length > 0 && cachedLiveAuth.port === Number(gateways[0].port) ? cachedLiveAuth : null;
  const account = (liveMatch && liveMatch.account) || iso.account || "";

  if (authFailed) {
    return {
      loggedIn: false,
      authFileValid: iso.valid,
      gateways,
      account,
      text: "模型调用未授权（AUTH_REQUIRED），请点击「去登录」完成授权",
    };
  }
  if (gateways.length > 0) {
    if (liveMatch && liveMatch.authenticated === false) {
      return {
        loggedIn: false,
        authFileValid: iso.valid,
        gateways,
        account,
        text: "网关已在线但尚未登录账号，请点击「去登录」完成授权",
      };
    }
    if ((liveMatch && liveMatch.authenticated === true) || iso.valid) {
      return {
        loggedIn: true,
        authFileValid: iso.valid,
        gateways,
        account,
        text: `网关在线（端口 ${gateways[0].port}）· ${iso.valid ? "凭证已持久化" : "内存已授权"}`,
      };
    }
    // 网关刚启动、尚未完成首次异步探测且无落盘凭证：诚实提示检测/未登录，不盲报已就绪
    return {
      loggedIn: false,
      authFileValid: false,
      gateways,
      account,
      text: "网关已启动但尚未检测到持久化凭证，若调用失败请点击「去登录」",
    };
  }
  if (iso.valid) {
    return {
      loggedIn: true,
      authFileValid: true,
      gateways,
      account,
      text: "独立持久化凭证已就绪（重启不掉登录，执行时按需启动网关）",
    };
  }
  return {
    loggedIn: false,
    authFileValid: false,
    gateways,
    account,
    text: "尚未完成独立网关登录，请点击「去登录」获取授权链接（5.13+ 一次授权后永久保留）",
  };
}

function readTelemetrySummary() {
  try {
    if (!fs.existsSync(TELEMETRY_FILE)) return null;
    const st = fs.statSync(TELEMETRY_FILE);
    const len = Math.min(st.size, 8192);
    const tail = readSlice(TELEMETRY_FILE, Math.max(0, st.size - len), len);
    const lines = tail.split(/\r?\n/).filter((l) => l.trim().startsWith("{"));
    if (lines.length === 0) return null;
    const last = JSON.parse(lines[lines.length - 1]);
    return { lastAt: last.at || 0, activeKey: last.activeKey || "", status: last.status || "" };
  } catch {
    return null;
  }
}

/**
 * 严格解析目标对话 ID：
 * - 若显式传入 preferredConv，直接采信；
 * - 否则仅在 allowRecentLastConv=true 且 last-conv.json 处于短 TTL（默认 120s）内时才允许回退；
 * - 绝不再从 status.json 乱猜旧对话 ID，杜绝多对话串台！
 */
function resolveActiveConvId(preferredConv, opts = {}) {
  const direct = String(preferredConv || "").trim();
  if (direct) return direct.replace(/^conv-/i, "");
  if (opts.allowFocusConv) {
    const fc = readFocusedConvInfo();
    const maxFocusAge = Number.isFinite(opts.focusMaxAgeMs) ? opts.focusMaxAgeMs : FOCUS_CONV_BIND_TTL_MS;
    if (fc && fc.conversationId && fc.updatedAt > 0 && (Date.now() - fc.updatedAt) <= maxFocusAge) {
      return fc.conversationId;
    }
  }
  if (!opts.allowRecentLastConv) return "";
  const lc = readJson(LAST_CONV_FILE, null);
  if (lc && typeof lc.conversationId === "string" && lc.conversationId.trim()) {
    const updatedAt = Number(lc.updatedAt || 0);
    const maxAge = Number.isFinite(opts.maxAgeMs) ? opts.maxAgeMs : LAST_CONV_MAX_AGE_MS;
    if (updatedAt > 0 && (Date.now() - updatedAt) <= maxAge) {
      return lc.conversationId.trim().replace(/^conv-/i, "");
    }
  }
  return "";
}

function buildPayload(req) {
  const { workspace, key, conv, full } = extractQueryParams(req);
  const store = readStatusStore();
  const focusInfo = readFocusedConvInfo();
  const selected = selectStateFromStore(store, workspace, key, conv, focusInfo);
  const auth = checkWorkBuddyAuth(selected.state);
  const transcript = buildTranscript(selected.state, full === "1" || full === "true");
  const boundConversations = listBoundConversations(store);
  const openCfgAt = (focusInfo && focusInfo.openConfigAt > 0 && (Date.now() - focusInfo.openConfigAt) <= 60000 && (!conv || conv === focusInfo.convKey))
    ? focusInfo.openConfigAt
    : 0;
  return {
    ok: true,
    now: Math.floor(Date.now() / 1000),
    resolvedConvId: resolveActiveConvId(conv, { allowRecentLastConv: false }),
    focusedConvKey: focusInfo ? focusInfo.convKey : "",
    focusedConvBound: Boolean(focusInfo && store.runs && store.runs[focusInfo.convKey] && store.runs[focusInfo.convKey].status !== "exited"),
    openConfigRequestedAt: openCfgAt,
    recentTriggerConvId: resolveActiveConvId("", { allowRecentLastConv: true }),
    state: selected.state,
    selectedKey: selected.selectedKey,
    matchScope: selected.matchScope,
    workspaces: selected.workspaces,
    boundConversations,
    auth,
    gateways: auth.gateways,
    telemetry: readTelemetrySummary(),
    transcript,
  };
}

function readGitLiveSnapshot(workspacePath) {
  if (!workspacePath || !fs.existsSync(workspacePath)) return "";
  try {
    const branch = execFileSync("git", ["-C", workspacePath, "rev-parse", "--abbrev-ref", "HEAD"], {
      encoding: "utf8", timeout: 800, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const st = execFileSync("git", ["-C", workspacePath, "status", "--short"], {
      encoding: "utf8", timeout: 800, windowsHide: true, stdio: ["ignore", "pipe", "ignore"],
    }).trim();
    const allLines = st ? st.split(/\r?\n/) : [];
    const lines = allLines.slice(0, 10);
    const stSummary = lines.length > 0
      ? (`未提交改动(${lines.length}${allLines.length > 10 ? "+" : ""}): ` + lines.join("; "))
      : "工作区干净";
    return `Git 分支: ${branch || "HEAD"} | ${stSummary}`;
  } catch {
    return "";
  }
}

function extractCompactHistoryContext(sessionId, opts = {}) {
  if (!sessionId) return { turns: 0, context: "" };
  const file = findSessionFile(sessionId);
  if (!file) return { turns: 0, context: "" };
  const parsed = parseWorkBuddyJsonl(file, true);
  if (!parsed || !Array.isArray(parsed.items)) return { turns: 0, context: "" };
  const dialogues = parsed.items.filter((it) => it && (it.kind === "user" || it.kind === "assistant") && it.text);
  if (dialogues.length === 0) return { turns: 0, context: "" };

  const touchedFiles = [];
  const seenFiles = new Set();
  for (const it of parsed.items) {
    if (!it) continue;
    const fp = (it.kind === "file" && (it.filePath || it.summary)) || (it.kind === "tool" && it.filePath) || "";
    if (fp && !seenFiles.has(fp)) {
      seenFiles.add(fp);
      touchedFiles.push(fp);
    }
  }
  const gitSnap = readGitLiveSnapshot(opts.workspace || "");

  const isAgyOnly = Boolean(opts.isAgyOnly);
  if (isAgyOnly && dialogues.length > 8) {
    const users = dialogues.filter((it) => it.kind === "user");
    const assistants = dialogues.filter((it) => it.kind === "assistant");
    const p0 = ["[P0 初始目标与工作区实时状态]"];
    if (users.length > 0) {
      p0.push("- 初始需求: " + clampText(users[0].text.replace(/\s+/g, " "), 260));
    }
    if (gitSnap) p0.push("- " + gitSnap);
    if (touchedFiles.length > 0) {
      p0.push("- 会话涉及文件: " + touchedFiles.slice(-10).join(", "));
    }
    const p1 = ["[P1 全部用户提问轨迹（共 " + users.length + " 条）]"];
    let uBudget = 1600;
    for (let i = 0; i < users.length; i++) {
      const line = `${i + 1}. ` + clampText(users[i].text.replace(/\s+/g, " "), 140);
      if (line.length > uBudget && i < users.length - 3) continue;
      p1.push(line);
      uBudget -= line.length;
      if (uBudget <= 0 && i < users.length - 3) {
        p1.push("…（中间省略，仅保留末尾最新诉求）");
        break;
      }
    }
    p1.push("\n[P1 最近 5 轮 WorkBuddy 最终结论]");
    let aBudget = 2200;
    for (const a of assistants.slice(-5)) {
      const row = "[WorkBuddy] " + clampText(a.text.replace(/\s+/g, " "), 420);
      if (row.length > aBudget && p1.length > 2) break;
      p1.push(row);
      aBudget -= row.length;
    }
    const p2 = `[P2 原始记录按需回查]\n- 完整对话数: ${dialogues.length} 条 | 本地文件: ${file}`;
    return { turns: dialogues.length, context: [p0.join("\n"), p1.join("\n"), p2].join("\n\n") };
  }

  const recent = dialogues.slice(-8);
  const lines = [];
  if (gitSnap) lines.push(`[工作区实时状态] ${gitSnap}`);
  if (touchedFiles.length > 0) lines.push(`[会话涉及文件] ${touchedFiles.slice(-8).join(", ")}`);
  let budget = 2600;
  for (const it of recent) {
    const row = (it.kind === "user" ? "[用户] " : "[WorkBuddy] ") + clampText(it.text.replace(/\s+/g, " "), 420);
    if (row.length > budget && lines.length > 0) break;
    lines.push(row);
    budget -= row.length;
  }
  return { turns: dialogues.length, context: lines.join("\n") };
}

function extractQueryParams(req) {
  const empty = { workspace: "", key: "", conv: "", all: "", full: "", project: "", session_id: "", session_title: "", session_action: "", playground: "", mode: "", model: "", effort: "", context_window: "", title: "", refresh: "", bind_id: "", message: "" };
  try {
    if (req && typeof req === "object") {
      if (req.query && typeof req.query === "object") {
        const q = req.query;
        return Object.assign({}, empty, {
          workspace: q.workspace || "",
          key: q.key || "",
          conv: q.conv || "",
          all: q.all || "",
          full: q.full || "",
          project: q.project || "",
          session_id: q.session_id || "",
          session_title: q.session_title || "",
          session_action: q.session_action || "",
          playground: q.playground != null ? String(q.playground) : "",
          mode: q.mode || "",
          model: q.model || "",
          effort: q.effort || "",
          context_window: q.context_window != null ? String(q.context_window) : "",
          title: q.title || "",
          refresh: q.refresh || "",
          bind_id: q.bind_id || "",
          message: q.message || "",
        });
      }
      if (typeof req.url === "string") {
        const u = new URL(req.url, "http://127.0.0.1");
        return {
          workspace: u.searchParams.get("workspace") || "",
          key: u.searchParams.get("key") || "",
          conv: u.searchParams.get("conv") || "",
          all: u.searchParams.get("all") || "",
          full: u.searchParams.get("full") || "",
          project: u.searchParams.get("project") || "",
          session_id: u.searchParams.get("session_id") || "",
          session_title: u.searchParams.get("session_title") || "",
          session_action: u.searchParams.get("session_action") || "",
          playground: u.searchParams.get("playground") || "",
          mode: u.searchParams.get("mode") || "",
          model: u.searchParams.get("model") || "",
          effort: u.searchParams.get("effort") || "",
          context_window: u.searchParams.get("context_window") || "",
          title: u.searchParams.get("title") || "",
          refresh: u.searchParams.get("refresh") || "",
          bind_id: u.searchParams.get("bind_id") || "",
          message: u.searchParams.get("message") || "",
        };
      }
      const s = (v) => (typeof v === "string" ? v : "");
      return {
        workspace: s(req.workspace),
        key: s(req.key),
        conv: s(req.conv),
        all: typeof req.all === "string" ? req.all : (req.all === true ? "1" : ""),
        full: typeof req.full === "string" ? req.full : (req.full === true ? "1" : ""),
        project: s(req.project),
        session_id: s(req.session_id),
        session_title: s(req.session_title),
        session_action: s(req.session_action),
        playground: typeof req.playground === "string" ? req.playground : (req.playground === true ? "1" : ""),
        mode: s(req.mode),
        model: s(req.model),
        effort: s(req.effort),
        context_window: req.context_window != null ? String(req.context_window) : "",
        title: s(req.title),
        refresh: typeof req.refresh === "string" ? req.refresh : (req.refresh === true ? "1" : ""),
        bind_id: s(req.bind_id),
        message: s(req.message),
      };
    }
    return empty;
  } catch {
    return empty;
  }
}

function syncSessionConfigToDesktopDb(sessionId, patch) {
  if (!sessionId || !patch || process.env.WORKBUDDY_SYNC_DESKTOP_DB === "0") {
    return { ok: false, skipped: true, updated: 0 };
  }
  if (!fs.existsSync(WB_DB)) return { ok: false, skipped: true, updated: 0 };
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return { ok: false, skipped: true, updated: 0 };
  let db = null;
  try {
    db = new DatabaseSync(WB_DB);
    db.exec("PRAGMA busy_timeout = 5000;");
    const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((r) => String(r.name)));
    const sets = [];
    const vals = [];
    if (Object.prototype.hasOwnProperty.call(patch, "model") && cols.has("model")) {
      sets.push("model = ?");
      vals.push(patch.model || null);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "effort") && cols.has("thought_level")) {
      sets.push("thought_level = ?");
      vals.push(patch.effort || null);
    }
    if (Object.prototype.hasOwnProperty.call(patch, "context_window") && cols.has("context_window")) {
      const cw = Number(patch.context_window || 0);
      sets.push("context_window = ?");
      vals.push(Number.isSafeInteger(cw) && cw > 0 ? cw : null);
    }
    if (sets.length === 0) return { ok: true, updated: 0 };
    if (cols.has("updated_at")) {
      sets.push("updated_at = ?");
      vals.push(Date.now());
    }
    vals.push(sessionId);
    const where = cols.has("deleted_at") ? "WHERE id = ? AND deleted_at IS NULL" : "WHERE id = ?";
    const info = db.prepare(`UPDATE sessions SET ${sets.join(", ")} ${where}`).run(...vals);
    const updated = Number((info && info.changes) || 0);
    if (updated > 0) {
      cachedOptionsData = null;
      cachedDbSessions = null;
    }
    return { ok: true, updated };
  } catch (err) {
    return { ok: false, updated: 0, error: String((err && err.message) || err) };
  } finally {
    try { if (db) db.close(); } catch {}
  }
}

function bindConversation(params) {
  try {
    const rawConv = String(params.conv || "").trim();
    // 优先级：显式 conv -> 近期聚焦对话 active-conv-focus.json(30min) -> 近期 /workbuddy 触发 last-conv.json(120s) -> workspace key
    const resolvedId = resolveActiveConvId(rawConv, { allowFocusConv: true, allowRecentLastConv: true });
    const conv = rawConv || (resolvedId ? ("conv-" + resolvedId) : "");
    const isNewPlayground = String(params.playground || "").trim() === "1" || String(params.workspace || "").trim() === "__new_playground__";
    const wsRaw = isNewPlayground ? createPlaygroundWorkspaceDir() : String(params.workspace || "").trim();
    const normWs = normalizeWsKey(wsRaw);
    const targetKey = conv || normWs;
    if (!targetKey) {
      return { ok: false, error: "Missing conversation id or workspace" };
    }
    const model = String(params.model || "").trim();
    const isAgOnly = model === "antigravity-only" || String(params.mode || "").trim() === "antigravity-only";
    const bindMode = isAgOnly ? "antigravity-only" : "codebuddy";
    const effort = isAgOnly ? "" : String(params.effort || "").trim();
    const ctxNum = Number(params.context_window || 0);
    const contextWindow = (!isAgOnly && Number.isSafeInteger(ctxNum) && ctxNum > 0) ? ctxNum : 0;
    const sessionId = isNewPlayground ? "" : String(params.session_id || "").trim();
    const sessionTitle = isNewPlayground ? "" : String(params.session_title || "").trim();
    const rawAction = String(params.session_action || "").trim().toLowerCase();
    const sessionAction = sessionId ? (rawAction === "fork" ? "fork" : "resume") : "new";
    const rawProject = String(params.project || "").trim();
    const project = isNewPlayground ? "独立任务" : (rawProject || (normWs ? path.basename(normWs) : "当前工作区"));
    const bindingId = "bind-" + Date.now() + "-" + process.pid;
    const hist = extractCompactHistoryContext(sessionId, { workspace: normWs || wsRaw, isAgyOnly: isAgOnly });

    const msgParts = [
      "/workbuddy [表单已选] [控制台已同步]",
      `项目="${project}"`,
      `路径="${normWs || wsRaw}"`,
      `会话ID="${sessionId}"`,
      `会话名="${sessionId ? sessionTitle : ""}"`,
      `模式="${bindMode}"`,
      `模型="${isAgOnly ? "antigravity-only" : model}"`,
      `思考深度="${effort}"`,
    ];
    if (contextWindow > 0) msgParts.push(`上下文="${contextWindow}"`);
    if (sessionId && !isAgOnly && sessionAction === "fork") msgParts.push('续聊方式="fork"');
    let fullBindMsg = msgParts.join(" ");
    if (hist.context) {
      fullBindMsg += `\n\n[最近历史对话上下文（共 ${hist.turns} 条，右侧控制台已加载）]\n${hist.context}`;
    }
    bindMessageCache.set(bindingId, fullBindMsg);
    if (bindMessageCache.size > 24) {
      const oldest = bindMessageCache.keys().next().value;
      bindMessageCache.delete(oldest);
    }

    const res = mutateStatusStore((store) => {
      const runs = store.runs;
      const now = Math.floor(Date.now() / 1000);
      const existing = runs[targetKey];
      if (existing && typeof existing === "object" && isEntryActivelyRunning(targetKey, existing, now)) {
        return { save: false, result: { ok: false, running: true, error: "Task is still running" } };
      }
      runs[targetKey] = {
        status: "ready",
        mode: sessionId ? sessionAction : "locked",
        session_action: sessionAction,
        workspace: normWs || wsRaw,
        ws_key: normWs || wsRaw,
        project,
        project_name: project,
        session: sessionId,
        session_id: sessionId,
        session_title: sessionTitle,
        model,
        effort,
        context_window: contextWindow || "",
        conv_id: targetKey,
        run_id: targetKey,
        imported_turns: hist.turns,
        binding_id: bindingId,
        auth_required: false,
        started_at: now,
        updated_at: now,
        finished_at: now,
      };
      const runningKeys = Object.keys(runs).filter((k) => runs[k] && (runs[k].status === "running" || runs[k].status === "stopping"));
      const activeKey = runningKeys.length > 0 ? runningKeys[0] : targetKey;
      return {
        save: true,
        activeKey,
        result: {
          ok: true,
          key: targetKey,
          binding_id: bindingId,
          history_turns: hist.turns,
          history_context: hist.context,
          entry: runs[targetKey],
        },
      };
    });

    // 若成功绑定到 conv-*，同步更新当前焦点绑定标记并清除待弹配置信号，保证侧栏重载自动重连且不重复弹抽屉
    if (res && res.ok && targetKey.startsWith("conv-")) {
      writeJsonFileAtomic(FOCUS_CONV_FILE, {
        conversationId: targetKey.replace(/^conv-/i, ""),
        convKey: targetKey,
        bound: true,
        workspace: normWs || wsRaw,
        sessionId,
        openConfigAt: 0,
        updatedAt: Date.now(),
      });
    }

    // 同步绑定档位到 workbuddy.db（保证在抽屉切换模型/思考深度/上下文也立刻同步桌面端）
    if (res && res.ok && sessionId && !isAgOnly) {
      const dbPatch = {};
      if (model) dbPatch.model = model;
      if (effort) dbPatch.effort = effort;
      if (contextWindow > 0) dbPatch.context_window = contextWindow;
      if (Object.keys(dbPatch).length > 0) {
        const dbRes = syncSessionConfigToDesktopDb(sessionId, dbPatch);
        res.dbUpdated = Number(dbRes.updated || 0);
      }
    }
    return res;
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function updateConversationConfig(params, bodyObj) {
  try {
    const b = bodyObj && typeof bodyObj === "object" ? bodyObj : {};
    const key = String(params.key || b.key || "").trim();
    const conv = String(params.conv || b.conv || "").trim();
    const ws = normalizeWsKey(params.workspace || b.workspace || "");
    const hasModel = Object.prototype.hasOwnProperty.call(b, "model") || params.model !== "";
    const hasEffort = Object.prototype.hasOwnProperty.call(b, "effort") || params.effort !== "";
    const hasCtx = Object.prototype.hasOwnProperty.call(b, "context_window") || params.context_window !== "";

    let resolvedSid = String(params.session_id || b.session_id || "").trim();
    const dbPatch = {};
    const res = mutateStatusStore((store) => {
      const runs = store.runs;
      let targetKey = key && runs[key] ? key : (conv && runs[conv] ? conv : (ws && runs[ws] ? ws : ""));
      if (!targetKey && ws) {
        for (const k of Object.keys(runs)) {
          const e = runs[k];
          if (e && e.status !== "exited" && normalizeWsKey(e.ws_key || e.workspace) === ws) {
            targetKey = k;
            break;
          }
        }
      }
      if (!targetKey || !runs[targetKey]) {
        return { save: false, result: { ok: false, notFound: true, error: "Active binding not found" } };
      }
      const entry = runs[targetKey];
      if (!resolvedSid) resolvedSid = String(entry.session_id || entry.session || "").trim();
      if (hasModel) {
        const mv = String(b.model != null ? b.model : params.model).trim();
        entry.model = mv;
        dbPatch.model = mv;
      }
      if (hasEffort) {
        const ev = String(b.effort != null ? b.effort : params.effort).trim();
        entry.effort = ev;
        dbPatch.effort = ev;
      }
      if (hasCtx) {
        const rawCw = b.context_window != null ? b.context_window : params.context_window;
        const cwNum = Number(rawCw || 0);
        entry.context_window = (Number.isSafeInteger(cwNum) && cwNum > 0) ? cwNum : "";
        dbPatch.context_window = entry.context_window;
      }
      entry.updated_at = Math.floor(Date.now() / 1000);
      return {
        save: true,
        activeKey: store.active_key || targetKey,
        result: {
          ok: true,
          key: targetKey,
          sessionId: resolvedSid,
          model: entry.model || "",
          effort: entry.effort || "",
          context_window: entry.context_window || "",
        },
      };
    });
    if (res && res.ok && resolvedSid && Object.keys(dbPatch).length > 0) {
      const dbRes = syncSessionConfigToDesktopDb(resolvedSid, dbPatch);
      res.dbUpdated = Number(dbRes.updated || 0);
    }
    return res;
  } catch (err) {
    return { ok: false, error: String((err && err.message) || err) };
  }
}

function renameSessionInDesktopDb(sessionId, newTitle) {
  if (!sessionId || !newTitle || process.env.WORKBUDDY_SYNC_DESKTOP_DB === "0") {
    return { ok: false, skipped: true, updated: 0 };
  }
  if (!fs.existsSync(WB_DB)) return { ok: false, skipped: true, updated: 0 };
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return { ok: false, skipped: true, updated: 0 };
  let db = null;
  try {
    db = new DatabaseSync(WB_DB);
    db.exec("PRAGMA busy_timeout = 5000;");
    const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((r) => String(r.name)));
    const nowMs = Date.now();
    let updated = 0;
    if (cols.has("custom_title")) {
      const sql = cols.has("deleted_at")
        ? "UPDATE sessions SET custom_title = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL"
        : "UPDATE sessions SET custom_title = ?, updated_at = ? WHERE id = ?";
      const info = db.prepare(sql).run(newTitle, nowMs, sessionId);
      updated = Number((info && info.changes) || 0);
    } else if (cols.has("title")) {
      const sql = cols.has("deleted_at")
        ? "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ? AND deleted_at IS NULL"
        : "UPDATE sessions SET title = ?, updated_at = ? WHERE id = ?";
      const info = db.prepare(sql).run(newTitle, nowMs, sessionId);
      updated = Number((info && info.changes) || 0);
    }
    if (updated > 0) {
      cachedOptionsData = null;
      cachedDbSessions = null;
    }
    return { ok: true, updated };
  } catch (err) {
    return { ok: false, updated: 0, error: String((err && err.message) || err) };
  } finally {
    try { if (db) db.close(); } catch {}
  }
}

function renameConversation(params) {
  try {
    const newTitle = String(params.title || "").replace(/\s+/g, " ").trim().slice(0, 80);
    if (!newTitle) return { ok: false, error: "Title cannot be empty" };
    const key = String(params.key || "").trim();
    const conv = String(params.conv || "").trim();
    const ws = normalizeWsKey(params.workspace || "");
    let resolvedSid = String(params.session_id || "").trim();
    const res = mutateStatusStore((store) => {
      const runs = store.runs;
      let targetKey = key && runs[key] ? key : (conv && runs[conv] ? conv : (ws && runs[ws] ? ws : ""));
      if (!targetKey && ws) {
        for (const k of Object.keys(runs)) {
          const e = runs[k];
          if (e && e.status !== "exited" && normalizeWsKey(e.ws_key || e.workspace) === ws) {
            targetKey = k;
            break;
          }
        }
      }
      if (!targetKey || !runs[targetKey]) {
        return { save: false, result: { ok: false, notFound: true, error: "Active binding not found" } };
      }
      if (!resolvedSid) {
        resolvedSid = String(runs[targetKey].session_id || runs[targetKey].session || "").trim();
      }
      runs[targetKey].session_title = newTitle;
      runs[targetKey].custom_title = newTitle;
      runs[targetKey].updated_at = Math.floor(Date.now() / 1000);
      return { save: true, activeKey: store.active_key || targetKey, result: { ok: true, key: targetKey, sessionId: resolvedSid, title: newTitle } };
    });
    if (res && res.ok && resolvedSid) {
      const dbRes = renameSessionInDesktopDb(resolvedSid, newTitle);
      res.dbUpdated = Number(dbRes.updated || 0);
    }
    return res;
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function verifyRunnerProcessIdentity(pid) {
  if (!Number.isInteger(pid) || pid <= 1 || pid === process.pid) {
    return { ok: false, dead: false, reason: "缺少有效运行进程 PID" };
  }
  if (!isProcessAlive(pid)) {
    return { ok: false, dead: true, reason: "原进程已退出，已清理残留运行状态。" };
  }
  if (process.platform === "win32") {
    let cmdline = "";
    try {
      const psQuery = `(Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" -EA SilentlyContinue).CommandLine`;
      cmdline = execFileSync("powershell", ["-NoProfile", "-Command", psQuery], { encoding: "utf8", timeout: 2500, windowsHide: true }).trim();
    } catch {}
    if (!cmdline || !/run-workbuddy|wb-gateway|codebuddy/i.test(cmdline)) {
      return { ok: false, dead: false, reason: "目标 PID 不属于 WorkBuddy 执行器，已拒绝终止无关进程。" };
    }
    return { ok: true, dead: false, cmdline };
  }
  let cmdline = "";
  try {
    cmdline = execFileSync("ps", ["-p", String(pid), "-o", "command="], { encoding: "utf8", timeout: 1500 }).trim();
  } catch {}
  if (cmdline && !/run-workbuddy|wb-gateway|codebuddy/i.test(cmdline)) {
    return { ok: false, dead: false, reason: "目标 PID 不属于 WorkBuddy 执行器，已拒绝终止无关进程。" };
  }
  return { ok: true, dead: false };
}

function stopRunningTask(params) {
  try {
    const key = String(params.key || "").trim();
    const conv = String(params.conv || "").trim();
    const ws = normalizeWsKey(params.workspace || "");
    const store = readStatusStore();
    const runs = store.runs || {};
    const isActiveSt = (e) => e && typeof e === "object" && (e.status === "running" || e.status === "stopping");
    let runKey = "";
    if (key && isActiveSt(runs[key])) runKey = key;
    else if (conv && isActiveSt(runs[conv])) runKey = conv;
    else {
      for (const [k, v] of Object.entries(runs)) {
        if (!isActiveSt(v)) continue;
        if ((key || conv) && String(v.conv_id || "").trim() === (key || conv)) { runKey = k; break; }
        if (ws && normalizeWsKey(v.ws_key || v.workspace) === ws) { runKey = k; break; }
      }
    }

    const cache = readGatewayCache();
    let gwStopped = false;
    for (const [portKey, g] of Object.entries(cache)) {
      if (ws && normalizeWsKey(g.cwd).toLowerCase() === ws.toLowerCase()) {
        try { process.kill(Number(g.pid), "SIGTERM"); gwStopped = true; } catch {}
        delete cache[portKey];
      }
    }
    if (gwStopped) {
      try {
        const tmp = `${GATEWAYS_FILE}.tmp.${process.pid}`;
        fs.writeFileSync(tmp, JSON.stringify(cache, null, 2), "utf8");
        fs.renameSync(tmp, GATEWAYS_FILE);
      } catch {}
    }

    if (!runKey || !runs[runKey]) {
      return gwStopped ? { ok: true, killed: true, gatewayStopped: true } : { ok: false, notFound: true, error: "No running WorkBuddy task found" };
    }

    const pid = resolveEntryPid(runKey, runs[runKey]);
    if (pid > 1) {
      const idCheck = verifyRunnerProcessIdentity(pid);
      if (idCheck.ok && !idCheck.dead) {
        if (process.platform === "win32") {
          try { execFileSync("taskkill", ["/T", "/F", "/PID", String(pid)], { stdio: "ignore", timeout: 3000, windowsHide: true }); } catch {}
        } else {
          // 级联终止 bash 执行器拉起的子进程（如 node wb-gateway.mjs run），避免 macOS/Linux 残留孤儿进程
          try { execFileSync("pkill", ["-TERM", "-P", String(pid)], { stdio: "ignore", timeout: 2000 }); } catch {}
          try { process.kill(pid, "SIGTERM"); } catch {}
        }
      }
    }

    return mutateStatusStore((st) => {
      const e = st.runs[runKey];
      if (!e || typeof e !== "object") return { save: false, result: { ok: true } };
      const now = Math.floor(Date.now() / 1000);
      e.status = "stopped";
      e.runner_pid = null;
      e.finished_at = now;
      e.updated_at = now;
      e.summary_preview = "已由用户在控制台手动中止。";
      return { save: true, activeKey: st.active_key || runKey, result: { ok: true, key: runKey, killed: true, status: "stopped" } };
    });
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function markWorkspaceExited(targetKey, requestedWs) {
  try {
    const normKey = String(targetKey || "").trim();
    const normWs = normalizeWsKey(requestedWs);
    const res = mutateStatusStore((store) => {
      const runs = store.runs;
      const now = Math.floor(Date.now() / 1000);
      if (normKey && runs[normKey] && typeof runs[normKey] === "object") {
        if (isEntryActivelyRunning(normKey, runs[normKey], now)) {
          return { save: false, result: { ok: false, running: true, error: "Task is still running" } };
        }
        runs[normKey].status = "exited";
        runs[normKey].updated_at = now;
        runs[normKey].finished_at = now;
        const runningKeys = Object.keys(runs).filter((k) => runs[k] && (runs[k].status === "running" || runs[k].status === "stopping"));
        const activeKey = runningKeys.length > 0 ? runningKeys[0] : (store.active_key === normKey ? "" : store.active_key);
        return { save: true, activeKey, result: { ok: true, key: normKey } };
      }
      if (normWs) {
        let mutated = false;
        let foundRunning = false;
        for (const k of Object.keys(runs)) {
          // 仅按 workspace 退出非 conv-* 条目，绝不误退其他并行对话的 conv-* 绑定！
          if (k.startsWith("conv-")) continue;
          const e = runs[k];
          if (!e || typeof e !== "object") continue;
          const eWs = normalizeWsKey(e.ws_key || e.workspace);
          if (eWs === normWs) {
            if (isEntryActivelyRunning(k, e, now)) foundRunning = true;
            else {
              e.status = "exited";
              e.updated_at = now;
              e.finished_at = now;
              mutated = true;
            }
          }
        }
        if (!mutated) {
          return foundRunning
            ? { save: false, result: { ok: false, running: true, error: "Task is still running" } }
            : { save: false, result: { ok: false, notFound: true, error: "No matching task found" } };
        }
        return { save: true, activeKey: "", result: { ok: true } };
      }
      return { save: false, result: { ok: false, notFound: true, error: "Task key no longer exists" } };
    });
    if (res && res.ok && normKey && normKey.startsWith("conv-")) {
      const fc = readFocusedConvInfo();
      if (fc && fc.convKey === normKey) {
        writeJsonFileAtomic(FOCUS_CONV_FILE, Object.assign({}, fc, { bound: false, updatedAt: Date.now() }));
      }
    }
    return res;
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
}

function getWorkspaceDiff(workspaceParam) {
  const ws = normalizeWsKey(workspaceParam);
  if (!ws || !fs.existsSync(ws)) {
    return { ok: false, isGit: false, error: "Workspace directory not found" };
  }
  const runGit = (args, maxBuf = 2 * 1024 * 1024) => {
    try {
      const out = execFileSync("git", args, {
        cwd: ws,
        encoding: "utf8",
        timeout: 3500,
        maxBuffer: maxBuf,
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
      return { ok: true, stdout: out || "" };
    } catch (err) {
      return { ok: false, stdout: (err && err.stdout ? String(err.stdout) : "") };
    }
  };

  const chk = runGit(["rev-parse", "--is-inside-work-tree"]);
  if (!chk.ok || chk.stdout.trim() !== "true") {
    return { ok: true, isGit: false, summary: { files: 0, added: 0, deleted: 0 }, files: [], truncated: false };
  }

  const hasHead = runGit(["rev-parse", "--verify", "HEAD"]).ok;
  const stRes = runGit(["status", "--porcelain=v1", "-uall"]);
  const statusMap = new Map();
  for (const rawLine of (stRes.stdout || "").split(/\r?\n/)) {
    if (!rawLine || rawLine.length < 4) continue;
    const xy = rawLine.slice(0, 2);
    let filePath = rawLine.slice(3).trim();
    if (filePath.includes(" -> ")) filePath = filePath.split(" -> ").pop().trim();
    if (filePath.startsWith('"') && filePath.endsWith('"')) {
      try { filePath = JSON.parse(filePath); } catch {}
    }
    if (!filePath) continue;
    if (xy === "??") statusMap.set(filePath, "?");
    else if (xy.includes("D")) statusMap.set(filePath, "D");
    else if (xy.includes("A")) statusMap.set(filePath, "A");
    else if (xy.includes("R")) statusMap.set(filePath, "R");
    else statusMap.set(filePath, "M");
  }

  const numstatArgs = hasHead ? ["diff", "HEAD", "--numstat"] : ["diff", "--numstat"];
  const numRes = runGit(numstatArgs);
  const statsMap = new Map();
  for (const line of (numRes.stdout || "").split(/\r?\n/)) {
    if (!line) continue;
    const parts = line.split("\t");
    if (parts.length < 3) continue;
    const added = parts[0] === "-" ? null : (parseInt(parts[0], 10) || 0);
    const deleted = parts[1] === "-" ? null : (parseInt(parts[1], 10) || 0);
    const fp = parts.slice(2).join("\t");
    statsMap.set(fp, { added, deleted, binary: parts[0] === "-" && parts[1] === "-" });
  }

  const diffArgs = hasHead ? ["diff", "HEAD", "--unified=3", "--no-color"] : ["diff", "--unified=3", "--no-color"];
  const diffRes = runGit(diffArgs, 4 * 1024 * 1024);
  const rawDiff = diffRes.stdout || "";
  const patchMap = new Map();
  if (rawDiff) {
    const chunks = rawDiff.split(/(?=^diff --git )/m);
    for (const chunk of chunks) {
      if (!chunk.startsWith("diff --git ")) continue;
      const firstLine = chunk.split(/\r?\n/, 1)[0] || "";
      const m = firstLine.match(/^diff --git a\/(.+?) b\/(.+)$/);
      const fp = m ? m[2] : "";
      if (fp) patchMap.set(fp, chunk.trimEnd());
    }
  }

  const allPaths = Array.from(new Set([...statusMap.keys(), ...statsMap.keys(), ...patchMap.keys()]));
  const files = [];
  let totalAdded = 0;
  let totalDeleted = 0;
  let usedBytes = 0;
  let truncated = false;

  for (const fp of allPaths) {
    const st = statusMap.get(fp) || "M";
    const stat = statsMap.get(fp) || { added: 0, deleted: 0, binary: false };
    let added = stat.added;
    let deleted = stat.deleted;
    let patch = patchMap.get(fp) || "";
    const binary = !!stat.binary;

    if (!patch && st === "?") {
      try {
        const abs = path.join(ws, fp);
        const fstat = fs.statSync(abs);
        if (fstat.isFile() && fstat.size <= 16384) {
          const buf = fs.readFileSync(abs);
          if (!buf.includes(0)) {
            const lines = buf.toString("utf8").split(/\r?\n/);
            added = lines.length;
            deleted = 0;
            patch = `@@ -0,0 +1,${lines.length} @@ (新文件)\n` + lines.map((l) => "+" + l).join("\n");
          } else {
            patch = "(二进制新文件)";
          }
        } else if (fstat.isFile()) {
          patch = `(新文件，${Math.round(fstat.size / 1024)} KB，已跳过正文预览)`;
        }
      } catch {}
    }

    if (typeof added === "number") totalAdded += added;
    if (typeof deleted === "number") totalDeleted += deleted;

    let fileTruncated = false;
    if (patch) {
      const remaining = MAX_DIFF_BYTES - usedBytes;
      if (remaining <= 0) {
        patch = "";
        fileTruncated = true;
        truncated = true;
      } else if (Buffer.byteLength(patch, "utf8") > remaining) {
        patch = patch.slice(0, Math.max(512, Math.floor(remaining * 0.85))) + "\n... (已截断)";
        fileTruncated = true;
        truncated = true;
        usedBytes = MAX_DIFF_BYTES;
      } else {
        usedBytes += Buffer.byteLength(patch, "utf8");
      }
    }

    files.push({
      path: fp,
      status: st,
      added: typeof added === "number" ? added : 0,
      deleted: typeof deleted === "number" ? deleted : 0,
      binary,
      patch,
      truncated: fileTruncated,
    });
  }

  return {
    ok: true,
    isGit: true,
    summary: { files: files.length, added: totalAdded, deleted: totalDeleted },
    files,
    truncated,
  };
}

let cachedGwQuota = null;
let cachedGwQuotaAt = 0;
let cachedTodayJsonl = null;
let cachedTodayJsonlAt = 0;
let cachedTodayJsonlDay = 0;

function decodeUuidV7TimestampMs(key) {
  const hex = String(key || "").trim().replace(/-/g, "").toLowerCase();
  if (!/^[0-9a-f]{12}7[0-9a-f]{3}[89ab][0-9a-f]{15}$/.test(hex)) return null;
  const ts = parseInt(hex.slice(0, 12), 16);
  if (!Number.isFinite(ts) || ts < 1577836800000 || ts > 4102444800000) return null;
  return ts;
}

function analyzeCreditJson(raw, startOfToday, startOf7d) {
  const res = { total: 0, today: 0, d7: 0, hasTimestampedKeys: false, hasNonTimestampedKeys: false };
  if (!raw) return res;
  try {
    const obj = typeof raw === "string" ? JSON.parse(raw) : raw;
    if (!obj || typeof obj !== "object") return res;
    let total = 0;
    let today = 0;
    let d7 = 0;
    for (const [k, v] of Object.entries(obj)) {
      const n = Number(v);
      if (!Number.isFinite(n) || n <= 0) continue;
      total += n;
      const ts = decodeUuidV7TimestampMs(k);
      if (ts !== null) {
        res.hasTimestampedKeys = true;
        if (ts >= startOfToday) today += n;
        if (ts >= startOf7d) d7 += n;
      } else {
        res.hasNonTimestampedKeys = true;
      }
    }
    res.total = Math.round(total * 100) / 100;
    res.today = Math.round(today * 100) / 100;
    res.d7 = Math.round(d7 * 100) / 100;
  } catch {}
  return res;
}

function parseJsonlLineTimestampMs(obj) {
  const rawTs = obj && (obj.timestamp ?? obj.createdAt ?? obj.ts);
  if (typeof rawTs === "number") return Number.isFinite(rawTs) ? rawTs : NaN;
  if (typeof rawTs === "string" && rawTs.trim()) {
    const asNum = Number(rawTs);
    if (Number.isFinite(asNum) && asNum > 1e11) return asNum;
    return Date.parse(rawTs);
  }
  return NaN;
}

function readJsonlUsageStats(sessionId) {
  if (!sessionId) return null;
  const fp = findSessionFile(sessionId);
  if (!fp) return null;
  try {
    const raw = fs.readFileSync(fp, "utf8");
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
    let latestInput = 0;
    let latestCached = 0;
    let totalOutput = 0;
    let totalInput = 0;
    let totalCached = 0;
    let sessionCredits = 0;
    let todayCredits = 0;
    let requests = 0;
    for (const line of raw.split(/\r?\n/)) {
      if (!line || !line.startsWith("{") || (!line.includes("usage") && !line.includes("rawUsage"))) continue;
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }
      const pd = obj && obj.providerData && typeof obj.providerData === "object" ? obj.providerData : null;
      const u = (pd && pd.usage) || (obj && obj.usage);
      const rawCredit = Number((pd && pd.rawUsage && pd.rawUsage.credit) ?? (u && u.credit) ?? 0);
      if (Number.isFinite(rawCredit) && rawCredit > 0) {
        sessionCredits += rawCredit;
        const tsNum = parseJsonlLineTimestampMs(obj);
        if (Number.isFinite(tsNum) && tsNum >= startOfToday) todayCredits += rawCredit;
      }
      if (!u || typeof u !== "object") continue;
      const inp = Number(u.inputTokens || u.input_tokens || 0);
      const out = Number(u.outputTokens || u.output_tokens || 0);
      let cached = Number(u.cachedReadTokens || u.cached_tokens || 0);
      if (!cached && Array.isArray(u.inputTokensDetails)) {
        for (const d of u.inputTokensDetails) {
          if (d && Number(d.cached_tokens) > 0) cached += Number(d.cached_tokens);
        }
      }
      if (inp > 0 || out > 0) {
        requests += Number(u.requests || 1);
        latestInput = inp;
        latestCached = cached;
        totalInput += inp;
        totalOutput += out;
        totalCached += cached;
      }
    }
    if (requests === 0 && sessionCredits === 0) return null;
    const cacheHitPct = totalInput > 0 ? Math.round((totalCached / totalInput) * 1000) / 10 : 0;
    return {
      latestInput,
      latestCached,
      totalInput,
      totalOutput,
      totalCached,
      cacheHitPct,
      requests,
      sessionCredits: Math.round(sessionCredits * 100) / 100,
      todayCredits: Math.round(todayCredits * 100) / 100,
    };
  } catch {
    return null;
  }
}

function readTodayJsonlCreditsBySession(startOfToday, forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedTodayJsonl && cachedTodayJsonlDay === startOfToday && now - cachedTodayJsonlAt < 15000) {
    return cachedTodayJsonl;
  }
  const bySession = new Map();
  const seenRoots = new Set();
  for (const root of SESSION_ROOTS) {
    if (!root || !fs.existsSync(root)) continue;
    let realRoot = root;
    try { realRoot = fs.realpathSync(root); } catch {}
    const rootKey = process.platform === "win32" ? realRoot.toLowerCase() : realRoot;
    if (seenRoots.has(rootKey)) continue;
    seenRoots.add(rootKey);
    let projDirs = [];
    try { projDirs = fs.readdirSync(realRoot, { withFileTypes: true }); } catch { continue; }
    for (const pd of projDirs) {
      if (!pd.isDirectory()) continue;
      const fullPd = path.join(realRoot, pd.name);
      let files = [];
      try { files = fs.readdirSync(fullPd, { withFileTypes: true }); } catch { continue; }
      for (const f of files) {
        if (!f.isFile() || !f.name.endsWith(".jsonl")) continue;
        const fp = path.join(fullPd, f.name);
        let st;
        try { st = fs.statSync(fp); } catch { continue; }
        if (st.mtimeMs < startOfToday) continue;
        const sid = f.name.slice(0, -6);
        let raw = "";
        try { raw = fs.readFileSync(fp, "utf8"); } catch { continue; }
        let sToday = 0;
        for (const line of raw.split(/\r?\n/)) {
          if (!line || !line.startsWith("{") || (!line.includes("usage") && !line.includes("rawUsage"))) continue;
          let obj;
          try { obj = JSON.parse(line); } catch { continue; }
          const pdObj = obj && obj.providerData && typeof obj.providerData === "object" ? obj.providerData : null;
          const u = (pdObj && pdObj.usage) || (obj && obj.usage);
          const rawCredit = Number((pdObj && pdObj.rawUsage && pdObj.rawUsage.credit) ?? (u && u.credit) ?? 0);
          if (!Number.isFinite(rawCredit) || rawCredit <= 0) continue;
          const tsNum = parseJsonlLineTimestampMs(obj);
          if (Number.isFinite(tsNum) && tsNum >= startOfToday) sToday += rawCredit;
        }
        if (sToday > 0) {
          const rounded = Math.round(sToday * 100) / 100;
          bySession.set(sid, Math.max(bySession.get(sid) || 0, rounded));
        }
      }
    }
  }
  cachedTodayJsonl = bySession;
  cachedTodayJsonlAt = now;
  cachedTodayJsonlDay = startOfToday;
  return bySession;
}

function readDbSessionUsage(sessionId, startOfToday, startOf7d) {
  const out = {
    used: 0,
    size: 0,
    sessionCredits: 0,
    todayCredits: 0,
    todaySessions: 0,
    todayBySession: new Map(),
    d7Credits: 0,
    allTimeCredits: 0,
    totalSessions: 0,
  };
  if (!fs.existsSync(WB_DB)) return out;
  const DatabaseSync = getDatabaseSync();
  if (!DatabaseSync) return out;
  let db = null;
  try {
    db = new DatabaseSync(WB_DB, { readOnly: true });
    const hasTable = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='session_usage'").get();
    if (!hasTable) return out;
    const hasSessions = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='sessions'").get();
    const sessCols = hasSessions ? new Set(db.prepare("PRAGMA table_info(sessions)").all().map((c) => String(c.name))) : new Set();
    const canJoinLastAct = hasSessions && sessCols.has("id") && sessCols.has("last_activity_at");
    const allRows = canJoinLastAct
      ? db.prepare("SELECT u.session_id, u.used, u.size, u.updated_at, u.credit_json, s.last_activity_at FROM session_usage u LEFT JOIN sessions s ON s.id = u.session_id").all()
      : db.prepare("SELECT session_id, used, size, updated_at, credit_json, NULL AS last_activity_at FROM session_usage").all();
    let todaySum = 0;
    let d7Sum = 0;
    let allSum = 0;
    for (const r of allRows) {
      const sid = String(r.session_id || "").trim();
      const stat = analyzeCreditJson(r.credit_json, startOfToday, startOf7d);
      allSum += stat.total;
      let rowToday = 0;
      let rowD7 = 0;
      if (stat.hasTimestampedKeys) {
        // 真实 WorkBuddy credit_json 的 key 为 UUIDv7，按每轮真实时间戳统计，不被旧会话点开刷新污染
        rowToday = stat.today;
        rowD7 = stat.d7;
      } else if (stat.hasNonTimestampedKeys) {
        // 兼容非 UUIDv7 键：优先以 sessions.last_activity_at（而非容易被浏览刷新的 session_usage.updated_at）判定
        const effTs = Number(r.last_activity_at || r.updated_at || 0);
        if (effTs >= startOfToday) rowToday = stat.total;
        if (effTs >= startOf7d) rowD7 = stat.total;
      }
      d7Sum += rowD7;
      if (rowToday > 0 && sid) {
        todaySum += rowToday;
        out.todayBySession.set(sid, Math.max(out.todayBySession.get(sid) || 0, rowToday));
      }
      if (sessionId && sid === sessionId) {
        out.used = Number(r.used || 0);
        out.size = Number(r.size || 0);
        out.sessionCredits = stat.total;
      }
    }
    out.todayCredits = Math.round(todaySum * 100) / 100;
    out.todaySessions = out.todayBySession.size;
    out.d7Credits = Math.round(d7Sum * 100) / 100;
    out.allTimeCredits = Math.round(allSum * 100) / 100;
    out.totalSessions = allRows.length;
  } catch {} finally {
    try { if (db) db.close(); } catch {}
  }
  return out;
}

function queryLocalGatewayJson(port, password, pathname, timeoutMs = 900) {
  return new Promise((resolve) => {
    if (!port || !password) return resolve(null);
    const req = http.request({
      host: "127.0.0.1",
      port: Number(port),
      path: pathname,
      method: "GET",
      timeout: timeoutMs,
      headers: {
        Authorization: "Bearer " + password,
        Accept: "application/json",
        "x-codebuddy-request": "1",
      },
    }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => {
        try {
          const parsed = JSON.parse(Buffer.concat(chunks).toString("utf8"));
          resolve(res.statusCode === 200 ? parsed : null);
        } catch {
          resolve(null);
        }
      });
    });
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve(null));
    req.end();
  });
}

async function readGatewayTelemetry(forceRefresh = false) {
  const now = Date.now();
  if (!forceRefresh && cachedGwQuota && now - cachedGwQuotaAt < 15000) {
    return cachedGwQuota;
  }
  const alive = listAliveGateways();
  if (alive.length === 0) {
    cachedGwQuota = { account: "", tokenUsageByModel: null, port: 0 };
    cachedGwQuotaAt = now;
    return cachedGwQuota;
  }
  alive.sort((a, b) => Number(b.startedAt || 0) - Number(a.startedAt || 0));
  const gw = alive[0];
  const [authRes, statsRes] = await Promise.all([
    queryLocalGatewayJson(gw.port, gw.password, "/api/v1/auth/account/status", 900),
    queryLocalGatewayJson(gw.port, gw.password, "/api/v1/stats/session", 900),
  ]);
  const account = (authRes && authRes.data && authRes.data.account && (authRes.data.account.userName || authRes.data.account.userId)) || "";
  const tokenUsageByModel = (statsRes && statsRes.data && statsRes.data.tokenUsageByModel) || null;
  cachedGwQuota = { account: String(account), tokenUsageByModel, port: Number(gw.port) };
  cachedGwQuotaAt = now;
  return cachedGwQuota;
}

function computeCurrentTotalSpent(dbUsage, jsonlUsage, todayJsonlMap, sessionId) {
  const dbSess = Number((dbUsage && dbUsage.sessionCredits) || 0);
  const jlSess = Number((jsonlUsage && jsonlUsage.sessionCredits) || 0);
  const mergedToday = new Map();
  if (dbUsage && dbUsage.todayBySession instanceof Map) {
    for (const [sid, val] of dbUsage.todayBySession.entries()) {
      if (val > 0) mergedToday.set(sid, val);
    }
  }
  if (todayJsonlMap instanceof Map) {
    for (const [sid, val] of todayJsonlMap.entries()) {
      if (val > 0) mergedToday.set(sid, Math.max(mergedToday.get(sid) || 0, val));
    }
  }
  if (sessionId && jsonlUsage && Number(jsonlUsage.todayCredits) > 0) {
    mergedToday.set(sessionId, Math.max(mergedToday.get(sessionId) || 0, Number(jsonlUsage.todayCredits)));
  }
  let todaySum = 0;
  for (const val of mergedToday.values()) todaySum += val;
  return {
    sessionCredits: Math.round(Math.max(dbSess, jlSess) * 100) / 100,
    todayCredits: Math.round(todaySum * 100) / 100,
    todaySessions: mergedToday.size,
  };
}

async function readUsageQuota(params) {
  const store = readStatusStore();
  const selected = selectStateFromStore(store, params.workspace, params.key, params.conv);
  const st = selected.state || {};
  const sessionId = String(params.session_id || st.session_id || st.session || "").trim();
  const force = params.refresh === "1" || params.refresh === "true";

  const now = new Date();
  const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const startOf7d = now.getTime() - 7 * 24 * 3600 * 1000;

  const dbUsage = readDbSessionUsage(sessionId, startOfToday, startOf7d);
  const jsonlUsage = readJsonlUsageStats(sessionId);
  const todayJsonlMap = readTodayJsonlCreditsBySession(startOfToday, force);
  const gwTel = await readGatewayTelemetry(force);
  const totals = computeCurrentTotalSpent(dbUsage, jsonlUsage, todayJsonlMap, sessionId);

  const ctxUsed = (jsonlUsage && jsonlUsage.latestInput) || dbUsage.used || 0;
  const boundCw = Number(st.context_window || 0);
  const ctxSize = (Number.isSafeInteger(boundCw) && boundCw > 0) ? boundCw : (dbUsage.size || 1000000);
  const ctxPct = ctxUsed > 0 && ctxSize > 0 ? Math.min(100, Math.round((ctxUsed / ctxSize) * 1000) / 10) : 0;

  return {
    ok: true,
    sessionId,
    account: gwTel.account || checkIsolatedAuthFile().account || "",
    gatewayPort: gwTel.port || 0,
    context: { used: ctxUsed, size: ctxSize, pct: ctxPct },
    tokens: jsonlUsage || { latestInput: 0, latestCached: 0, totalInput: 0, totalOutput: 0, totalCached: 0, cacheHitPct: 0, requests: 0 },
    credits: {
      session: totals.sessionCredits,
      today: totals.todayCredits,
      todaySessions: totals.todaySessions,
    },
    gatewayTokens: gwTel.tokenUsageByModel || null,
    updatedAt: Date.now(),
  };
}

function runGwSubcommandAsync(gwArgs, timeoutMs = 45000) {
  return new Promise((resolve) => {
    execFile(process.execPath, [GW_SCRIPT_PATH, ...gwArgs], {
      encoding: "utf8",
      timeout: timeoutMs,
      windowsHide: true,
      env: process.env,
    }, (err, stdout, stderr) => {
      const text = String(stdout || "").trim();
      let obj = null;
      try { obj = JSON.parse(text.split(/\r?\n/).pop() || "{}"); } catch {}
      resolve({ ok: !err && !!(obj && obj.ok), obj, stdout: text, stderr: String(stderr || "").trim() });
    });
  });
}

async function initiateDirectLogin(params) {
  if (process.env.WORKBUDDY_LOGIN_DRY_RUN === "1") {
    return { ok: true, dryRun: true, authUrl: "https://example.invalid/workbuddy-login-dry-run", port: 19180 };
  }
  const ws = normalizeWsKey(params.workspace || "") || os.homedir();
  const alive = listAliveGateways();
  let gw = alive.length > 0 ? alive[0] : null;
  if (!gw) {
    const startRes = await runGwSubcommandAsync(["start", "--cwd", fs.existsSync(ws) ? ws : os.homedir(), "--port", "19180", "--permission-mode", "acceptEdits", "--timeout-ms", "45000"], 50000);
    if (!startRes.ok || !startRes.obj) {
      return { ok: false, error: (startRes.obj && startRes.obj.error) || startRes.stderr || "启动网关失败" };
    }
    gw = startRes.obj;
  }
  const authRes = await queryLocalGatewayJson(gw.port, gw.password, "/api/v1/auth/account/status", 3000);
  if (authRes && authRes.data && authRes.data.authenticated) {
    cachedLiveAuth = {
      checkedAt: Date.now(),
      port: Number(gw.port),
      authenticated: true,
      account: String((authRes.data.account && (authRes.data.account.userName || authRes.data.account.userId)) || ""),
    };
    return { ok: true, alreadyAuthenticated: true, account: cachedLiveAuth.account, port: Number(gw.port) };
  }
  const urlRes = await runGwSubcommandAsync(["login-url", "--port", String(gw.port), "--password", String(gw.password)], 20000);
  if (!urlRes.ok || !urlRes.obj || !urlRes.obj.authUrl) {
    return { ok: false, error: (urlRes.obj && urlRes.obj.error) || "网关未返回登录链接" };
  }
  return { ok: true, authUrl: urlRes.obj.authUrl, port: Number(gw.port), pid: Number(gw.pid || 0) };
}

function resolveAgentApiCommand() {
  const batPath = path.join(os.homedir(), ".gemini", "antigravity", "bin", "agentapi.bat");
  if (process.platform === "win32" && fs.existsSync(batPath)) {
    try {
      const txt = fs.readFileSync(batPath, "utf8");
      const m = txt.match(/"([^"]+language_server\.exe)"/i);
      if (m && m[1] && fs.existsSync(m[1])) {
        return { exe: m[1], prefix: ["agentapi"] };
      }
    } catch {}
    return { exe: batPath, prefix: [] };
  }
  const unixCandidates = [
    path.join(os.homedir(), ".gemini", "antigravity", "bin", "agentapi"),
    "/opt/homebrew/bin/agentapi",
    "/usr/local/bin/agentapi",
  ];
  for (const cand of unixCandidates) {
    if (fs.existsSync(cand)) return { exe: cand, prefix: [] };
  }
  return { exe: "agentapi", prefix: [] };
}

function sendMessageToAntigravityChat(params, bodyObj) {
  const b = bodyObj && typeof bodyObj === "object" ? bodyObj : {};
  const bindId = String(params.bind_id || b.bind_id || "").trim();
  const message = (bindId && bindMessageCache.get(bindId)) || String(b.message || params.message || "").trim();
  const explicitConv = String(params.conv || b.conv || "").trim();
  const convId = resolveActiveConvId(explicitConv, { allowFocusConv: true, allowRecentLastConv: true });
  if (!message) return { ok: false, error: "缺少待发送的消息内容" };
  if (!convId) {
    return {
      ok: false,
      staleConv: true,
      error: "未识别到当前对话 ID（已拒绝投递到过期历史对话防止串台），请从对话内胶囊打开面板或手动粘贴已复制的指令。",
    };
  }
  if (process.env.WORKBUDDY_SEND_CHAT_DRY_RUN === "1") {
    return { ok: true, dryRun: true, via: "agentapi", convId, length: message.length };
  }
  const cmd = resolveAgentApiCommand();
  try {
    execFileSync(cmd.exe, [...cmd.prefix, "send-message", "--as-user", convId, message], {
      encoding: "utf8",
      timeout: 12000,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    return { ok: true, via: "agentapi", convId };
  } catch (err) {
    const stderr = err && err.stderr ? String(err.stderr).trim() : "";
    return { ok: false, error: stderr || String((err && err.message) || err) };
  }
}

function clearNonRunningRuns(keepKey) {
  return mutateStatusStore((store) => {
    const keep = {};
    for (const [k, v] of Object.entries(store.runs || {})) {
      if (k === keepKey || (v && v.status === "running")) keep[k] = v;
    }
    store.runs = keep;
    const activeKey = keep[store.active_key] ? store.active_key : "";
    return { save: true, activeKey, result: { ok: true, kept: Object.keys(keep).length } };
  });
}

async function start() {
  const hasSdk =
    process.env.ANTIGRAVITY_LS_ADDRESS &&
    process.env.ANTIGRAVITY_CSRF_TOKEN &&
    process.env.ANTIGRAVITY_SIDECAR_WEB_PORT;

  if (hasSdk) {
    const { SidecarApp } = await import("sidecar_sdk");
    const app = new SidecarApp();
    app.page("/", () => readHtml());
    app.api("/api/status", (req) => buildPayload(req), "GET");
    app.api("/api/options", (req) => {
      const q = (req && req.query) || {};
      return readPickerOptions(q.fresh === "1");
    }, "GET");
    app.api("/api/sessions", (req) => {
      const q = extractQueryParams(req);
      return { ok: true, sessions: listSessions(q.workspace, q.all === "1") };
    }, "GET");
    app.api("/api/diff", (req) => {
      const q = extractQueryParams(req);
      return getWorkspaceDiff(q.workspace);
    }, "GET");
    app.api("/api/quota", async (req) => readUsageQuota(extractQueryParams(req)), "GET");
    app.api("/api/login", async (req) => initiateDirectLogin(extractQueryParams(req)), "POST");
    app.api("/api/bind", (req) => bindConversation(extractQueryParams(req)), "POST");
    app.api("/api/send-chat", (req) => {
      const q = extractQueryParams(req);
      let bodyObj = null;
      if (req && req.body) {
        if (typeof req.body === "object") bodyObj = req.body;
        else if (typeof req.body === "string") { try { bodyObj = JSON.parse(req.body); } catch {} }
      }
      return sendMessageToAntigravityChat(q, bodyObj);
    }, "POST");
    app.api("/api/rename", (req) => renameConversation(extractQueryParams(req)), "POST");
    app.api("/api/update-config", (req) => {
      const q = extractQueryParams(req);
      let bodyObj = null;
      if (req && req.body) {
        if (typeof req.body === "object") bodyObj = req.body;
        else if (typeof req.body === "string") { try { bodyObj = JSON.parse(req.body); } catch {} }
      }
      return updateConversationConfig(q, bodyObj);
    }, "POST");
    app.api("/api/stop", (req) => stopRunningTask(extractQueryParams(req)), "POST");
    app.api("/api/exit", (req) => {
      const q = extractQueryParams(req);
      return markWorkspaceExited(q.key || q.conv, q.workspace);
    }, "POST");
    app.api("/api/clear", () => {
      const store = readStatusStore();
      return clearNonRunningRuns(store.active_key);
    }, "POST");
    app.api("/healthz", () => ({ ok: true }), "GET");
    await app.run();
    return;
  }

  if (process.env.WORKBUDDY_CONSOLE_STANDALONE !== "1") {
    console.error("[workbuddy-console] Antigravity sidecar_sdk environment not detected. Refusing to start unauthenticated standalone server (set WORKBUDDY_CONSOLE_STANDALONE=1 for local debugging).");
    process.exit(1);
  }

  const port = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 18766);
  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || "/").split("?")[0];
    const query = extractQueryParams(req);
    const json = (data, code = 200) => {
      res.writeHead(code, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
      res.end(JSON.stringify(data));
    };
    if (urlPath.endsWith("/api/status")) return json(buildPayload(req));
    if (urlPath.endsWith("/api/options")) return json(readPickerOptions(query.fresh === "1"));
    if (urlPath.endsWith("/api/sessions")) return json({ ok: true, sessions: listSessions(query.workspace, query.all === "1") });
    if (urlPath.endsWith("/api/diff")) return json(getWorkspaceDiff(query.workspace));
    if (urlPath.endsWith("/api/quota")) return json(await readUsageQuota(query));
    if (urlPath.endsWith("/api/login")) return json(await initiateDirectLogin(query));
    if (urlPath.endsWith("/api/clear")) {
      const store = readStatusStore();
      return json(clearNonRunningRuns(store.active_key));
    }
    if (urlPath.endsWith("/api/bind")) return json(bindConversation(query));
    if (urlPath.endsWith("/api/send-chat")) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(body || "{}"); } catch {}
        json(sendMessageToAntigravityChat(query, parsed));
      });
      return;
    }
    if (urlPath.endsWith("/api/rename")) return json(renameConversation(query));
    if (urlPath.endsWith("/api/update-config")) {
      let body = "";
      req.on("data", (c) => (body += c));
      req.on("end", () => {
        let parsed = null;
        try { parsed = JSON.parse(body || "{}"); } catch {}
        json(updateConversationConfig(query, parsed));
      });
      return;
    }
    if (urlPath.endsWith("/api/stop")) return json(stopRunningTask(query));
    if (urlPath.endsWith("/api/exit")) return json(markWorkspaceExited(query.key || query.conv, query.workspace));
    if (urlPath.endsWith("/healthz")) {
      res.writeHead(200, { "Content-Type": "text/plain" });
      return res.end("ok");
    }
    res.writeHead(200, { "Content-Type": "text/html; charset=utf-8" });
    res.end(readHtml());
  });
  server.listen(port, "127.0.0.1", () => console.log("WorkBuddy Console standalone on http://127.0.0.1:" + port));
}

start().catch((e) => {
  console.error("[workbuddy-console] fatal:", e && e.stack ? e.stack : e);
  process.exit(1);
});
