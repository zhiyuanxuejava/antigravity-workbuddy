#!/usr/bin/env node
/**
 * wb-gateway.mjs — WorkBuddy 本地网关客户端 / 生命周期管理
 *
 * 通道：官方本地网关 `codebuddy --serve` + 原生 ACP 协议（`/api/v1/acp` + SSE）。
 * 本模块仅使用 Node 内置模块，支持：
 *   - 独立隔离持久化登录态（5.13+ 通过官方 CODEBUDDY_AUTH_FILE_PATH 隔离落盘，重启不掉登录）
 *   - 自动自愈 cbhome/projects -> ~/.workbuddy/projects 软链/Junction（双端共享 .jsonl）
 *   - ACP 原位续聊、热切模型/思考深度/上下文窗口/权限模式（严格校验 RPC 返回并缓存 live 能力）
 *   - ACP 多图直传（--image），符合官方 { type: "image", data, mimeType } 规范
 *   - 写锁冲突时优先尝试 ACP 队列投递（session/enqueue_followup / session/enqueue_message）
 *   - 自动清理死网关缓存与过期临时文件
 *
 * 子命令（全部输出单行 JSON 到 stdout）：
 *   start             --cwd <dir> [--port n] [--permission-mode m] [--model m] [--effort e] [--timeout-ms n]
 *   health            --port n --password p
 *   run               --port n --password p --text-file f --events f --out f [--cwd dir] [--session id]
 *                     [--model m] [--effort e] [--context-window n] [--mode m] [--image path ...]
 *                     [--heartbeat-ms n] [--no-queue-on-lock] [--legacy-runs] [--timeout-ms n]
 *   sync-db           --session id --cwd dir [--title t] [--model m] [--effort e] [--context-window n] [--status s] [--db path]
 *   excluded-sessions [--db path]
 *   auth-status       [--port n --password p]
 *   capabilities      [--db path]
 *   ensure-junction   [--cb-home dir]
 *   cleanup           [--max-age-hours n] [--keep n]
 *   probe / cancel / sessions / across / live / status / auth / login-url / stop
 */

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import http from "node:http";
import { spawn, spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const DEFAULTS = {
  port: 19180,
  timeoutMs: 900000,
  permissionMode: "acceptEdits",
};

const REPEATABLE_FLAGS = new Set(["image"]);
const MAX_IMAGE_BYTES = 15 * 1024 * 1024;
const MIME_BY_EXT = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".gif": "image/gif",
};

export function parseArgs(argv) {
  const out = { _: [], images: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith("--")) {
        out[key] = true;
      } else {
        if (REPEATABLE_FLAGS.has(key)) {
          if (key === "image") out.images.push(next);
          if (!Array.isArray(out[key])) out[key] = [];
          out[key].push(next);
        } else {
          out[key] = next;
        }
        i++;
      }
    } else {
      out._.push(a);
    }
  }
  return out;
}

function emit(obj) {
  process.stdout.write(JSON.stringify(obj) + "\n");
}

function fail(code, message, extra, exitCode = 1) {
  emit(Object.assign({ ok: false, code: code, error: message }, extra || {}));
  process.exit(exitCode);
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

function stateRootDir() {
  return process.env.WORKBUDDY_STATE_DIR || path.join(process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), ".workbuddy"), "antigravity-workbuddy");
}

function wbConfigDir() {
  return process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), ".workbuddy");
}

export function resolveDesktopDbPath(explicitPath) {
  if (explicitPath) return explicitPath;
  const primary = path.join(wbConfigDir(), "workbuddy.db");
  if (fs.existsSync(primary) || process.env.WORKBUDDY_CONFIG_DIR) return primary;
  if (process.platform === "darwin") {
    const appSupportDb = path.join(os.homedir(), "Library", "Application Support", "WorkBuddy", "workbuddy.db");
    if (fs.existsSync(appSupportDb)) return appSupportDb;
  }
  return primary;
}

function cbHomeDir() {
  return process.env.WORKBUDDY_CB_HOME || path.join(stateRootDir(), "cbhome");
}

export function resolveIsolatedAuthFile(cbHome = cbHomeDir()) {
  if (process.env.WORKBUDDY_AUTH_FILE_PATH) return path.resolve(process.env.WORKBUDDY_AUTH_FILE_PATH);
  return path.join(cbHome, "auth", "workbuddy-gateway.info");
}

function capabilitiesPath() {
  return path.join(stateRootDir(), "live-capabilities.json");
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

function writeJsonAtomic(filePath, obj) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
  fs.renameSync(tmp, filePath);
}

function api(port, password, pathname, method, body, timeoutMs) {
  return new Promise((resolve) => {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body), "utf8");
    const req = http.request(
      {
        host: "127.0.0.1",
        port: port,
        path: pathname,
        method: method || "GET",
        timeout: timeoutMs || 15000,
        headers: Object.assign(
          { Authorization: "Bearer " + password, Accept: "application/json", "x-codebuddy-request": "1" },
          data ? { "Content-Type": "application/json", "Content-Length": data.length } : {}
        ),
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try {
            json = JSON.parse(text);
          } catch (_) {}
          resolve({ status: res.statusCode, text: text, json: json });
        });
      }
    );
    req.on("timeout", () => {
      req.destroy(new Error("timeout"));
    });
    req.on("error", (e) => resolve({ status: 0, text: "", json: null, error: String(e.message || e) }));
    if (data) req.write(data);
    req.end();
  });
}

function compareSemverDesc(a, b) {
  const pa = String(a || "").split(".").map((n) => parseInt(n, 10) || 0);
  const pb = String(b || "").split(".").map((n) => parseInt(n, 10) || 0);
  const len = Math.max(pa.length, pb.length);
  for (let i = 0; i < len; i++) {
    if ((pb[i] || 0) !== (pa[i] || 0)) return (pb[i] || 0) - (pa[i] || 0);
  }
  return String(b).localeCompare(String(a));
}

function discoverWindowsWorkBuddyHomes() {
  const roots = [];
  const add = (p) => {
    const clean = String(p || "").trim().replace(/^["']|["']$/g, "");
    if (clean && !roots.includes(clean)) roots.push(clean);
  };
  if (process.env.LOCALAPPDATA) {
    add(path.join(process.env.LOCALAPPDATA, "Programs", "WorkBuddy"));
    add(path.join(process.env.LOCALAPPDATA, "Programs", "workbuddy"));
  }
  if (process.env.ProgramFiles) add(path.join(process.env.ProgramFiles, "WorkBuddy"));
  if (process.env["ProgramFiles(x86)"]) add(path.join(process.env["ProgramFiles(x86)"], "WorkBuddy"));
  const regKeys = [
    "HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
    "HKLM\\Software\\WOW6432Node\\Microsoft\\Windows\\CurrentVersion\\Uninstall",
  ];
  for (const rk of regKeys) {
    try {
      const r = spawnSync("reg", ["query", rk, "/s", "/f", "WorkBuddy", "/d"], {
        windowsHide: true,
        encoding: "utf8",
        timeout: 2500,
      });
      if (r.status === 0 && r.stdout) {
        for (const ln of String(r.stdout).split(/\r?\n/)) {
          const m = ln.match(/^\s*(?:InstallLocation|DisplayIcon|UninstallString)\s+REG_\w+\s+(.+)$/i);
          if (!m) continue;
          let val = m[1].trim();
          if (val.startsWith('"')) val = val.slice(1).split('"')[0];
          else val = val.replace(/,\d+$/, "").trim();
          if (/\.exe$/i.test(val)) val = path.dirname(val);
          if (val && fs.existsSync(val)) add(val);
        }
      }
    } catch {}
  }
  return roots;
}

function discoverDarwinWorkBuddyHomes() {
  const roots = [];
  const add = (p) => {
    const clean = String(p || "").trim();
    if (clean && !roots.includes(clean)) roots.push(clean);
  };
  add("/Applications/WorkBuddy.app/Contents");
  add(path.join(os.homedir(), "Applications", "WorkBuddy.app", "Contents"));
  // Discover custom macOS install locations via Spotlight (mdfind) or running WorkBuddy process.
  try {
    const md = spawnSync("mdfind", ["kMDItemFSName == 'WorkBuddy.app'"], { encoding: "utf8", timeout: 2000 });
    if (md.status === 0 && md.stdout) {
      for (const ln of String(md.stdout).split(/\r?\n/)) {
        const appPath = ln.trim();
        if (appPath && appPath.endsWith(".app") && fs.existsSync(path.join(appPath, "Contents"))) {
          add(path.join(appPath, "Contents"));
        }
      }
    }
  } catch {}
  try {
    const ps = spawnSync("ps", ["-ax", "-o", "command="], { encoding: "utf8", timeout: 1500 });
    if (ps.status === 0 && ps.stdout) {
      for (const ln of String(ps.stdout).split(/\r?\n/)) {
        const m = ln.match(/(\/[^\n]*?WorkBuddy\.app\/Contents)\b/i);
        if (m && m[1] && fs.existsSync(m[1])) add(m[1]);
      }
    }
  } catch {}
  return roots;
}

export function resolveCli() {
  const candidates = [];
  if (process.env.WORKBUDDY_CLI_BIN) candidates.push(process.env.WORKBUDDY_CLI_BIN);
  const homeRoots = [];
  const addHome = (p) => {
    const clean = String(p || "").trim();
    if (clean && !homeRoots.includes(clean)) homeRoots.push(clean);
  };
  if (process.env.WORKBUDDY_HOME) addHome(process.env.WORKBUDDY_HOME);
  if (process.platform === "darwin") {
    for (const r of discoverDarwinWorkBuddyHomes()) addHome(r);
  } else if (process.platform === "win32") {
    for (const r of discoverWindowsWorkBuddyHomes()) addHome(r);
  } else {
    addHome("/opt/WorkBuddy");
    addHome(path.join(os.homedir(), ".local", "share", "WorkBuddy"));
  }
  for (const wbHome of homeRoots) {
    // WorkBuddy 5.13+ versioned layout: <wbHome>/versions/<latest>/resources/app.asar.unpacked/cli/bin/codebuddy
    const versionsDir = path.join(wbHome, "versions");
    if (fs.existsSync(versionsDir)) {
      try {
        const dirs = fs.readdirSync(versionsDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => d.name)
          .sort(compareSemverDesc);
        for (const ver of dirs) {
          candidates.push(path.join(versionsDir, ver, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy"));
        }
      } catch (_) {}
    }
    // Legacy layout & macOS Resources casing
    candidates.push(path.join(wbHome, "resources", "app.asar.unpacked", "cli", "bin", "codebuddy"));
    candidates.push(path.join(wbHome, "Resources", "app.asar.unpacked", "cli", "bin", "codebuddy"));
  }
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return process.env.WORKBUDDY_CLI_NAME || "codebuddy";
}

function resolveNode() {
  if (process.env.WORKBUDDY_NODE_BIN && fs.existsSync(process.env.WORKBUDDY_NODE_BIN)) {
    return process.env.WORKBUDDY_NODE_BIN;
  }
  return process.execPath;
}

function isBundledScript(cliPath) {
  return /\.(js|mjs|cjs)$/i.test(cliPath) || (cliPath.endsWith("codebuddy") && fs.existsSync(cliPath) && !/\.exe$/i.test(cliPath));
}

export function supportsAuthFilePathOverride(cliPath) {
  try {
    if (!cliPath || !fs.existsSync(cliPath)) return false;
    const cliRoot = path.dirname(path.dirname(path.resolve(cliPath)));
    const bundle = path.join(cliRoot, "dist", "codebuddy-lite-wb.mjs");
    if (!fs.existsSync(bundle)) return false;
    const buf = fs.readFileSync(bundle);
    return buf.includes(Buffer.from("CODEBUDDY_AUTH_FILE_PATH", "utf8"));
  } catch {
    return false;
  }
}

export function hasValidIsolatedAuthFile(authFile = resolveIsolatedAuthFile()) {
  try {
    if (!authFile || !fs.existsSync(authFile)) return { valid: false, exists: false, reason: "missing" };
    // WorkBuddy logout marker: <authFile>.logout
    if (fs.existsSync(authFile + ".logout")) return { valid: false, exists: true, reason: "logged_out" };
    const st = fs.statSync(authFile);
    if (!st.isFile() || st.size < 20) return { valid: false, exists: true, reason: "too_small" };
    const raw = fs.readFileSync(authFile, "utf8").trim();
    if (!raw) return { valid: false, exists: true, reason: "empty" };
    const obj = JSON.parse(raw);
    if (!obj || typeof obj !== "object") return { valid: false, exists: true, reason: "invalid_json" };
    const flat = JSON.stringify(obj);
    const hasCred = Boolean(
      obj.accessToken ||
      obj.refreshToken ||
      obj.token ||
      obj.auth ||
      obj.account ||
      obj.userId ||
      obj.uid ||
      /"(?:accessToken|refreshToken|token|userId|userName)"\s*:/i.test(flat)
    );
    if (!hasCred) return { valid: false, exists: true, reason: "no_credentials" };
    const account = String(
      (obj.account && (obj.account.userName || obj.account.label || obj.account.userId)) ||
      obj.userName ||
      obj.userId ||
      ""
    ).trim();
    return { valid: true, exists: true, size: st.size, mtimeMs: st.mtimeMs, account };
  } catch (e) {
    return { valid: false, exists: fs.existsSync(authFile), reason: String((e && e.message) || e) };
  }
}

export function ensureProjectsJunction(cbHome = cbHomeDir(), desktopProjects = path.join(wbConfigDir(), "projects")) {
  try {
    fs.mkdirSync(cbHome, { recursive: true });
    fs.mkdirSync(desktopProjects, { recursive: true });
    const linkPath = path.join(cbHome, "projects");
    const targetNorm = path.resolve(desktopProjects);
    let targetReal = targetNorm;
    try {
      targetReal = path.resolve(fs.realpathSync(targetNorm));
    } catch {}

    let lstat = null;
    try {
      lstat = fs.lstatSync(linkPath);
    } catch {}

    if (lstat) {
      if (lstat.isSymbolicLink()) {
        try {
          const curTarget = path.resolve(fs.realpathSync(linkPath));
          const same = process.platform === "win32"
            ? curTarget.toLowerCase() === targetReal.toLowerCase()
            : curTarget === targetReal;
          if (same) return { ok: true, status: "linked", linkPath, target: targetReal };
        } catch {}
        // 损坏或指向旧路径的符号链接，安全重建
        try { fs.unlinkSync(linkPath); } catch {
          try { fs.rmSync(linkPath, { recursive: true, force: true }); } catch {}
        }
      } else if (lstat.isDirectory()) {
        const entries = fs.readdirSync(linkPath);
        if (entries.length === 0) {
          fs.rmdirSync(linkPath);
        } else {
          return { ok: true, status: "non_empty_dir_kept", linkPath, target: targetNorm, entries: entries.length };
        }
      } else {
        return { ok: false, status: "blocked_by_file", linkPath, target: targetNorm };
      }
    }

    const symType = process.platform === "win32" ? "junction" : "dir";
    fs.symlinkSync(targetNorm, linkPath, symType);
    return { ok: true, status: "created", type: symType, linkPath, target: targetNorm };
  } catch (e) {
    return { ok: false, status: "error", error: String((e && e.message) || e) };
  }
}

function cachePath() {
  return path.join(stateRootDir(), "gateways.json");
}

function readAllGateways(pruneDead = false) {
  let all = {};
  try {
    all = JSON.parse(fs.readFileSync(cachePath(), "utf8")) || {};
  } catch (_) {
    return {};
  }
  if (!pruneDead) return all;
  let dirty = false;
  for (const k of Object.keys(all)) {
    const g = all[k];
    if (!g || !g.pid || !isProcessAlive(Number(g.pid))) {
      delete all[k];
      dirty = true;
    }
  }
  if (dirty) {
    try { writeJsonAtomic(cachePath(), all); } catch (_) {}
  }
  return all;
}

function readGatewayCache(port) {
  const all = readAllGateways(false);
  return all[String(port)] || null;
}

function writeGatewayCache(port, entry) {
  const all = readAllGateways(true);
  all[String(port)] = entry;
  writeJsonAtomic(cachePath(), all);
}

export function cleanupRuntimeArtifacts(opts = {}) {
  const root = stateRootDir();
  const maxAgeMs = Math.max(1, Number(opts.maxAgeHours || 48)) * 3600 * 1000;
  const keepCount = Math.max(5, Number(opts.keep || 30));
  const now = Date.now();
  const prefixes = ["wb-events-", "wb-prompt-", "wb-last-", "wb-run-"];
  let removedFiles = 0;
  let prunedGateways = 0;

  try {
    const before = Object.keys(readAllGateways(false)).length;
    const after = Object.keys(readAllGateways(true)).length;
    prunedGateways = Math.max(0, before - after);
  } catch {}

  try {
    if (fs.existsSync(root)) {
      const files = fs.readdirSync(root, { withFileTypes: true }).filter((d) => d.isFile()).map((d) => d.name);
      for (const prefix of prefixes) {
        const matched = files
          .filter((f) => f.startsWith(prefix))
          .map((f) => {
            const full = path.join(root, f);
            try {
              const st = fs.statSync(full);
              return { full, mtimeMs: st.mtimeMs };
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs);

        for (let i = 0; i < matched.length; i++) {
          const m = matched[i];
          if (i >= keepCount || (now - m.mtimeMs) > maxAgeMs) {
            try {
              fs.unlinkSync(m.full);
              removedFiles++;
            } catch {}
          }
        }
      }
    }
  } catch {}

  return { ok: true, removedFiles, prunedGateways };
}

function saveLiveCapabilities(update) {
  if (!update || typeof update !== "object") return;
  try {
    let prev = {};
    try { prev = JSON.parse(fs.readFileSync(capabilitiesPath(), "utf8")) || {}; } catch {}
    const next = Object.assign({}, prev, update, { updatedAt: Date.now() });
    writeJsonAtomic(capabilitiesPath(), next);
  } catch {}
}

function captureCapabilitiesFromAcpResult(rpcResult) {
  const res = rpcResult && rpcResult.result;
  if (!res || typeof res !== "object") return;
  const patch = {};
  const modelsNode = res.models || res;
  if (Array.isArray(modelsNode.availableModels) && modelsNode.availableModels.length > 0) {
    patch.availableModels = modelsNode.availableModels
      .map((m) => {
        if (typeof m === "string") return { slug: m, name: m };
        if (m && typeof m === "object") {
          const slug = String(m.modelId || m.id || m.slug || "").trim();
          const name = String(m.name || m.displayName || slug).trim();
          return slug ? { slug, name, description: String(m.description || "").trim() } : null;
        }
        return null;
      })
      .filter(Boolean);
    if (modelsNode.currentModelId) patch.currentModelId = String(modelsNode.currentModelId);
  }
  if (Array.isArray(res.configOptions) && res.configOptions.length > 0) {
    patch.configOptions = res.configOptions;
  }
  if (Object.keys(patch).length > 0) {
    saveLiveCapabilities(patch);
  }
}

function spawnGatewayDetached({ exe, args, cwd, env, logPath, errPath, gwDir, port }) {
  // Windows 关键防卡死：Node.js spawn 在 Win32 下会以 bInheritHandles=TRUE 创建子进程，
  // 若常驻网关从被捕获 stdout/stderr 的父进程链拉起，网关会继承外层匿名管道写端，
  // 导致 run-workbuddy.ps1 退出后外层（如 Antigravity run_command）永久卡等 EOF。
  // 解法：通过 WMI Win32_Process.Create 由 WMI 服务代为创建短命 helper（与当前进程树完全无关、
  // 不继承任何句柄），helper 再以文件句柄重定向启动网关并把 PID 写回，彻底零管道句柄泄漏。
  // 可通过 WORKBUDDY_DETACH_MODE=spawn 强制回退到普通 spawn。
  if (process.platform === "win32" && process.env.WORKBUDDY_DETACH_MODE !== "spawn") {
    const stamp = `${port}-${process.pid}-${Date.now()}`;
    const specFile = path.join(gwDir, `launch-${stamp}.json`);
    const pidFile = path.join(gwDir, `launch-${stamp}.pid`);
    try {
      fs.writeFileSync(specFile, JSON.stringify({ exe, args, cwd, env, logPath, errPath, pidFile }), "utf8");
      const selfScript = fileURLToPath(import.meta.url);
      const cmdLine = `"${process.execPath}" "${selfScript}" _spawn-detached --spec "${specFile}"`;
      const psScript = [
        "$ErrorActionPreference = 'Stop'",
        "$si = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }",
        "$r = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{ CommandLine = $env:WB_DETACH_CMD; CurrentDirectory = $env:WB_DETACH_CWD; ProcessStartupInformation = $si }",
        "exit [int]$r.ReturnValue",
      ].join("; ");
      const psBin = fs.existsSync("C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe")
        ? "C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe"
        : "powershell.exe";
      const r = spawnSync(psBin, ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", psScript], {
        env: Object.assign({}, process.env, { WB_DETACH_CMD: cmdLine, WB_DETACH_CWD: cwd }),
        stdio: "ignore",
        windowsHide: true,
        timeout: 20000,
      });
      if (r.status === 0) {
        const deadline = Date.now() + 10000;
        while (Date.now() < deadline) {
          if (fs.existsSync(pidFile)) {
            const pidNum = Number(fs.readFileSync(pidFile, "utf8").trim());
            if (Number.isInteger(pidNum) && pidNum > 1) {
              try { fs.unlinkSync(pidFile); } catch {}
              try { fs.unlinkSync(specFile); } catch {}
              return { pid: pidNum, child: null, isolated: true };
            }
          }
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        }
      }
    } catch (_) {}
    try { fs.unlinkSync(specFile); } catch {}
    try { fs.unlinkSync(pidFile); } catch {}
  }

  const out = fs.openSync(logPath, "w");
  const err = fs.openSync(errPath, "w");
  const child = spawn(exe, args, { cwd, env, detached: true, windowsHide: true, stdio: ["ignore", out, err] });
  child.unref();
  try { fs.closeSync(out); } catch {}
  try { fs.closeSync(err); } catch {}
  return { pid: child.pid, child, isolated: false };
}

function cmdSpawnDetached(args) {
  const specFile = args.spec;
  if (!specFile || !fs.existsSync(specFile)) process.exit(2);
  let spec = null;
  try {
    spec = JSON.parse(fs.readFileSync(specFile, "utf8"));
  } catch (_) {
    process.exit(2);
  }
  const out = fs.openSync(spec.logPath, "w");
  const err = fs.openSync(spec.errPath, "w");
  const child = spawn(spec.exe, spec.args, {
    cwd: spec.cwd,
    env: spec.env,
    detached: true,
    windowsHide: true,
    stdio: ["ignore", out, err],
  });
  child.unref();
  try { fs.closeSync(out); } catch {}
  try { fs.closeSync(err); } catch {}
  if (spec.pidFile) {
    try { fs.writeFileSync(spec.pidFile, String(child.pid || 0), "utf8"); } catch {}
  }
  try { fs.unlinkSync(specFile); } catch {}
  process.exit(0);
}

async function cmdStart(args) {
  const cwd = args.cwd;
  if (!cwd || !fs.existsSync(cwd)) fail("BAD_CWD", "workspace not found: " + cwd);
  const port = Number(args.port || DEFAULTS.port);
  const timeoutMs = Number(args["timeout-ms"] || 60000);
  const perm = args["permission-mode"] || DEFAULTS.permissionMode;
  const model = typeof args.model === "string" ? args.model.trim() : "";
  const effort = typeof args.effort === "string" ? args.effort.trim() : "";

  const cli = resolveCli();
  const node = resolveNode();
  const gwDir = path.join(stateRootDir(), "gateways");
  fs.mkdirSync(gwDir, { recursive: true });

  // 定期顺手清理死网关和过期临时文件（低开销）
  try { readAllGateways(true); } catch {}

  const normCwd = (v) => {
    try {
      const r = path.resolve(String(v || ""));
      return process.platform === "win32" ? r.toLowerCase() : r;
    } catch (_) {
      return String(v || "").toLowerCase();
    }
  };

  // 同工作区网关复用：按工作区遍历全部存活网关（不限定请求端口），
  // ACP 支持动态热切模型/思考深度/上下文/模式，不再因改模型或换端口重启丢登录态
  const targetCwdNorm = normCwd(cwd);
  const allLive = Object.values(readAllGateways(true));
  const candidates = allLive
    .filter((g) => g && g.password && g.port && normCwd(g.cwd) === targetCwdNorm && isProcessAlive(Number(g.pid)))
    .sort((a, b) => (Number(a.port) === port ? -1 : (Number(b.port) === port ? 1 : Number(b.startedAt || 0) - Number(a.startedAt || 0))));

  for (const cached of candidates) {
    const reusePort = Number(cached.port);
    const h = await api(reusePort, cached.password, "/api/v1/health", "GET", undefined, 2000);
    if (h.status === 200 && h.json && h.json.data && h.json.data.status === "ok") {
      emit({
        ok: true,
        reused: true,
        port: reusePort,
        password: cached.password,
        pid: cached.pid || 0,
        cwd: cwd,
        model: model || cached.model || "",
        effort: effort || cached.effort || "",
        authMode: cached.authMode || "unknown",
        authFile: cached.authFile || "",
      });
      return;
    }
  }

  const logPath = path.join(gwDir, "gateway-" + port + ".log");
  const errPath = path.join(gwDir, "gateway-" + port + ".err");

  const serveFlags = ["--serve", "--port", String(port), "--auth", "password", "--permission-mode", perm];
  if (model) serveFlags.push("--model", model);
  if (effort) serveFlags.push("--effort", effort);
  const cliArgs = isBundledScript(cli) ? [cli, ...serveFlags] : serveFlags;
  const exe = isBundledScript(cli) ? node : cli;

  const cbHome = cbHomeDir();
  fs.mkdirSync(cbHome, { recursive: true });
  const junctionRes = ensureProjectsJunction(cbHome);

  // 关键策略：
  // 1) 强制注入 CODEBUDDY_FORCE_LITE_WB_BUNDLE=1，确保桌面版 CLI 稳定加载 lite-wb bundle；
  // 2) 使用独立 cbhome，且自动建立 cbhome/projects -> ~/.workbuddy/projects 软链共享会话；
  // 3) 若 WorkBuddy CLI (5.13+) 支持官方 CODEBUDDY_AUTH_FILE_PATH，默认走独立持久化凭证文件
  //    `<cbHome>/auth/workbuddy-gateway.info`，与桌面端公共 auth 文件完全隔离、重启不掉登录！
  //    旧版 CLI (<5.13) 或显式设置 WORKBUDDY_CRED_IN_MEMORY=1 时回退内存凭证模式；
  // 4) 双变量关闭历史自动清理：同时注入新版 CODEBUDDY_SESSION_HISTORY_CLEANUP=0 与旧版
  //    CODEBUDDY_DISABLE_SESSION_HISTORY_CLEANUP=1，防止误删用户历史 .jsonl。
  const authFile = resolveIsolatedAuthFile(cbHome);
  const canPersistAuth = supportsAuthFilePathOverride(cli);
  const forceMemory = process.env.WORKBUDDY_CRED_IN_MEMORY === "1";
  const forcePersist = process.env.WORKBUDDY_CRED_IN_MEMORY === "0";
  const usePersistentAuth = !forceMemory && (forcePersist || canPersistAuth);
  const disableCleanup = process.env.WORKBUDDY_DISABLE_CLEANUP !== "0";

  const childEnv = Object.assign({}, process.env, {
    CODEBUDDY_CONFIG_DIR: cbHome,
    CODEBUDDY_FORCE_LITE_WB_BUNDLE: "1",
  });
  if (usePersistentAuth) {
    fs.mkdirSync(path.dirname(authFile), { recursive: true, mode: 0o700 });
    childEnv.CODEBUDDY_AUTH_FILE_PATH = authFile;
    delete childEnv.CODEBUDDY_CREDENTIALS_IN_MEMORY;
  } else {
    childEnv.CODEBUDDY_CREDENTIALS_IN_MEMORY = "1";
    delete childEnv.CODEBUDDY_AUTH_FILE_PATH;
  }
  if (disableCleanup) {
    childEnv.CODEBUDDY_SESSION_HISTORY_CLEANUP = "0";
    childEnv.CODEBUDDY_DISABLE_SESSION_HISTORY_CLEANUP = "1";
  } else {
    delete childEnv.CODEBUDDY_SESSION_HISTORY_CLEANUP;
    delete childEnv.CODEBUDDY_DISABLE_SESSION_HISTORY_CLEANUP;
  }

  const launched = spawnGatewayDetached({
    exe,
    args: cliArgs,
    cwd,
    env: childEnv,
    logPath,
    errPath,
    gwDir,
    port,
  });
  const child = launched.child;
  const pid = launched.pid;

  let password = "";
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await sleep(500);
    let log = "";
    try {
      log = fs.readFileSync(logPath, "utf8");
    } catch (_) {}
    const cleanLog = log.replace(/\x1b\[[0-9;]*m/g, "");
    const m = cleanLog.match(/Password\s+(\S+)/);
    if (m) password = m[1];
    if (password) {
      const h = await api(port, password, "/api/v1/health", "GET", undefined, 1500);
      if (h.status === 200 && h.json && h.json.data && h.json.data.status === "ok") {
        const authMode = usePersistentAuth ? "isolated_file" : "memory";
        writeGatewayCache(port, {
          port,
          password,
          pid,
          cwd,
          cbHome,
          permissionMode: perm,
          model,
          effort,
          authMode,
          authFile: usePersistentAuth ? authFile : "",
          startedAt: Date.now(),
        });
        emit({
          ok: true,
          reused: false,
          port,
          password,
          pid,
          cwd,
          model,
          effort,
          authMode,
          authFile: usePersistentAuth ? authFile : "",
          junction: junctionRes.status,
        });
        return;
      }
    }
    const exitedEarly = child
      ? (child.exitCode !== null && child.exitCode !== undefined)
      : (pid > 1 && !isProcessAlive(pid));
    if (exitedEarly && !password) {
      let tail = "";
      try {
        tail = fs.readFileSync(errPath, "utf8").slice(-600);
      } catch (_) {}
      fail("GATEWAY_EXITED", "gateway exited before becoming ready (exit=" + (child ? child.exitCode : "dead") + ")", { detail: tail });
    }
  }
  fail("GATEWAY_TIMEOUT", "gateway did not become healthy within " + timeoutMs + "ms");
}

async function cmdHealth(args) {
  const r = await api(Number(args.port), args.password, "/api/v1/health", "GET", undefined, 4000);
  if (r.status === 200 && r.json && r.json.data) {
    emit({ ok: true, data: r.json.data });
  } else {
    emit({ ok: false, status: r.status, error: (r.json && r.json.error && r.json.error.message) || r.error || "unhealthy" });
    process.exit(1);
  }
}

export function buildPromptContentBlocks(text, imagePaths = []) {
  const blocks = [{ type: "text", text: String(text || "") }];
  const attached = [];
  for (const rawPath of Array.isArray(imagePaths) ? imagePaths : []) {
    const p = String(rawPath || "").trim();
    if (!p) continue;
    if (!fs.existsSync(p)) {
      return { ok: false, code: "BAD_IMAGE", error: "Image file not found: " + p };
    }
    const st = fs.statSync(p);
    if (!st.isFile()) {
      return { ok: false, code: "BAD_IMAGE", error: "Image path is not a regular file: " + p };
    }
    if (st.size === 0 || st.size > MAX_IMAGE_BYTES) {
      return { ok: false, code: "BAD_IMAGE", error: `Image size out of bounds (1B..15MB): ${p} (${st.size}B)` };
    }
    const ext = path.extname(p).toLowerCase();
    const mimeType = MIME_BY_EXT[ext];
    if (!mimeType) {
      return { ok: false, code: "BAD_IMAGE", error: `Unsupported image format (${ext}): ${p}. Allowed: png, jpg, jpeg, webp, gif` };
    }
    const data = fs.readFileSync(p).toString("base64");
    blocks.push({ type: "image", data, mimeType });
    attached.push({ path: path.resolve(p), mimeType, bytes: st.size });
  }
  return { ok: true, blocks, attached };
}

function extractTextFromEvent(obj, acc) {
  if (!obj || typeof obj !== "object") return;
  if (obj.content && typeof obj.content === "object" && typeof obj.content.markdown === "string") {
    acc.text.push(obj.content.markdown);
    if (obj.agent && typeof obj.agent === "object") {
      if (typeof obj.agent.sessionId === "string") acc.sessionId = obj.agent.sessionId;
      if (Array.isArray(obj.agent.toolCalls)) acc.toolCalls = obj.agent.toolCalls.length;
    }
    if (obj.status === "failed") acc.errors.push("run_failed");
    return;
  }
  if (obj.agent && typeof obj.agent === "object" && typeof obj.agent.sessionId === "string") {
    acc.sessionId = obj.agent.sessionId;
  }

  const params = obj.params || {};
  const update = params.update || obj.update;
  if (update && typeof update === "object") {
    const kind = update.sessionUpdate || update.type;
    const content = update.content;
    if (content && typeof content === "object") {
      const t = content.text || (content.type === "text" ? content.text : "");
      if (t) {
        if (kind === "agent_thought_chunk" || kind === "agent_thought") acc.thinking.push(t);
        else acc.text.push(t);
      }
    }
    if (typeof update.text === "string") acc.text.push(update.text);
    if (update.toolCall || update.sessionUpdate === "tool_call") acc.tools.push(update);
  }
  if (obj.type === "result") {
    if (typeof obj.result === "string" && obj.result) acc.finalFromResult = obj.result;
    if (obj.usage && typeof obj.usage === "object") acc.usage = obj.usage;
    if (obj.session_id) acc.sessionId = obj.session_id;
    if (obj.subtype === "error_during_execution") acc.errors.push("error_during_execution");
  }
  if (obj.result && typeof obj.result === "object" && Array.isArray(obj.result.content)) {
    for (const c of obj.result.content) {
      if (c && c.type === "text" && c.text) acc.text.push(c.text);
    }
  }
  if (typeof obj.sessionId === "string" && obj.sessionId) acc.sessionId = obj.sessionId;
  if (obj.params && typeof obj.params.sessionId === "string") acc.sessionId = obj.params.sessionId;
}

function detectAuthFailure(text, acc) {
  if (!text) return false;
  const trimmed = String(text).trim();
  if (trimmed.length > 500) return false;
  if (acc && ((acc.toolCalls || 0) > 0 || (Array.isArray(acc.tools) && acc.tools.length > 0))) return false;
  return /^(?:Error:\s*)?(?:AuthenticationRequiredError|Authentication required(?:\b|\.)|请(?:先)?登录|\/login\b)/i.test(trimmed);
}

async function runCore(args) {
  const port = Number(args.port);
  const password = args.password;
  const textFile = args["text-file"];
  const eventsFile = args.events;
  const outFile = args.out;
  const timeoutMs = Number(args["timeout-ms"] || DEFAULTS.timeoutMs);
  if (!textFile || !fs.existsSync(textFile)) fail("BAD_INPUT", "text file not found: " + textFile, {}, 2);
  const prompt = fs.readFileSync(textFile, "utf8");

  const live = await api(port, password, "/api/v1/sessions/live", "GET", undefined, 5000);
  if (live.json && live.json.data && live.json.data.writerOccupied) {
    fail("WRITER_OCCUPIED", "WorkBuddy desktop holds an active writer on session " + (live.json.data.sessionId || "unknown"), {
      hint: "HINT_WRITER_OCCUPIED",
      sessionId: live.json.data.sessionId || "",
    });
  }

  const body = {
    id: "agy-" + Date.now() + "-" + Math.random().toString(16).slice(2, 8),
    type: "message",
    version: "1.0",
    source: {
      platform: "generic",
      sender: { id: "antigravity", name: "Antigravity" },
      conversation: { id: "antigravity-workbuddy", type: "direct" },
    },
    payload: { text: prompt },
    timeoutMs: timeoutMs,
  };
  if (args.session) body.sessionId = String(args.session);

  const created = await api(port, password, "/api/v1/runs", "POST", body, 20000);
  if (created.status !== 202 && created.status !== 200) {
    const msg = (created.json && created.json.error && created.json.error.message) || created.error || "run rejected (status " + created.status + ")";
    fail("RUN_REJECTED", msg, { status: created.status });
  }
  const runId = created.json && created.json.data && created.json.data.runId;
  if (!runId) fail("RUN_NO_ID", "gateway accepted but returned no runId", { raw: created.text });

  const acc = { text: [], thinking: [], tools: [], errors: [], usage: null, sessionId: "", finalFromResult: "" };
  const evStream = fs.createWriteStream(eventsFile, { flags: "w" });
  const startedAt = Date.now();
  let stopReason = "unknown";
  let transportError = "";

  await new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: port,
        path: "/api/v1/runs/" + encodeURIComponent(runId) + "/stream",
        method: "GET",
        headers: { Authorization: "Bearer " + password, Accept: "text/event-stream", "x-codebuddy-request": "1" },
      },
      (res) => {
        if (res.statusCode !== 200) {
          transportError = "stream status " + res.statusCode;
          res.resume();
          res.on("end", resolve);
          return;
        }
        let buf = "";
        let curEvent = "";
        const timer = setTimeout(() => {
          try { req.destroy(new Error("stream timeout")); } catch (_) {}
          stopReason = "timeout";
        }, timeoutMs);
        res.setEncoding("utf8");
        res.on("data", (chunk) => {
          buf += chunk;
          let idx;
          while ((idx = buf.indexOf("\n")) >= 0) {
            const line = buf.slice(0, idx).replace(/\r$/, "");
            buf = buf.slice(idx + 1);
            if (line.startsWith("event:")) { curEvent = line.slice(6).trim(); continue; }
            if (line.startsWith("data:")) {
              const payload = line.slice(5).trim();
              if (payload) {
                evStream.write(JSON.stringify({ event: curEvent || "message", data: payload, ts: Date.now() }) + "\n");
                try { extractTextFromEvent(JSON.parse(payload), acc); } catch (_) {}
              }
              continue;
            }
            if (line === "") {
              if (curEvent === "done" || curEvent === "error") {
                stopReason = curEvent;
                clearTimeout(timer);
                res.destroy();
                resolve();
                return;
              }
              curEvent = "";
            }
          }
        });
        res.on("end", () => { clearTimeout(timer); if (stopReason === "unknown") stopReason = "stream_end"; resolve(); });
        res.on("error", () => { clearTimeout(timer); if (stopReason === "unknown") stopReason = "stream_error"; resolve(); });
      }
    );
    req.on("error", (e) => { transportError = String(e.message || e); resolve(); });
    req.end();
  });

  evStream.end();

  const finalText = acc.finalFromResult || acc.text.join("");
  if (outFile) fs.writeFileSync(outFile, finalText, "utf8");
  const authRequired = detectAuthFailure(finalText, acc);
  const hasText = finalText.trim().length > 0;
  const ok = (stopReason === "done" || stopReason === "stream_end") && !authRequired && hasText;
  const result = {
    ok,
    runId,
    stopReason,
    durationMs: Date.now() - startedAt,
    textLength: finalText.length,
    thinkingLength: acc.thinking.join("").length,
    toolCalls: acc.toolCalls || acc.tools.length,
    sessionId: acc.sessionId,
    usage: acc.usage,
    errors: acc.errors,
    authRequired,
    transportError,
    out: outFile || "",
  };
  if (authRequired) {
    return Object.assign({ code: "AUTH_REQUIRED", error: "WorkBuddy account not signed in (model call rejected)", hint: "HINT_AUTH_REQUIRED" }, result);
  }
  return result;
}

function waitStreamEnd(stream) {
  return new Promise((resolve) => {
    if (!stream || stream.writableEnded) return resolve();
    stream.once("finish", resolve);
    stream.once("error", resolve);
    stream.end();
  });
}

function acpConnect(port, password, timeoutMs = 10000) {
  return new Promise((resolve) => {
    const req = http.request(
      {
        host: "127.0.0.1",
        port: port,
        path: "/api/v1/acp/connect",
        method: "POST",
        timeout: timeoutMs,
        headers: {
          Authorization: "Bearer " + password,
          Accept: "application/json",
          "x-codebuddy-request": "1",
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (c) => chunks.push(c));
        res.on("end", () => {
          const text = Buffer.concat(chunks).toString("utf8");
          let json = null;
          try { json = JSON.parse(text); } catch (_) {}
          const connectionId = (json && (json.connectionId || (json.data && json.data.connectionId))) || "";
          resolve({ status: res.statusCode, connectionId, json, text });
        });
      }
    );
    req.on("timeout", () => req.destroy(new Error("acp connect timeout")));
    req.on("error", (e) => resolve({ status: 0, connectionId: "", json: null, text: "", error: String(e.message || e) }));
    req.end();
  });
}

function acpSendResponse(port, password, connId, reqId, resultObj) {
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify({ jsonrpc: "2.0", id: reqId, result: resultObj }), "utf8");
    const req = http.request(
      {
        host: "127.0.0.1",
        port: port,
        path: "/api/v1/acp",
        method: "POST",
        timeout: 10000,
        headers: {
          Authorization: "Bearer " + password,
          "x-codebuddy-request": "1",
          "acp-connection-id": connId,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": payload.length,
        },
      },
      (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode }));
      }
    );
    req.on("timeout", () => req.destroy());
    req.on("error", () => resolve({ status: 0 }));
    req.write(payload);
    req.end();
  });
}

export function isSafeReadOnlyBashCommand(cmd) {
  const raw = String(cmd || "").trim();
  if (!raw) return false;
  // 拒绝任何输出重定向、命令替换、写盘/安装/破坏性 git 操作
  if (/(?:^|[^0-9])>>?\s|<<|\$\(|`/.test(raw)) return false;
  if (/\b(?:tee|rm|rmdir|mv|cp|touch|chmod|chown|del|erase|ren|rename|move|copy|mkdir|sed\s+-i|perl\s+-i|set-content|add-content|out-file|new-item|remove-item|clear-content)\b/i.test(raw)) return false;
  const segments = raw.split(/\s*(?:&&|\|\||\||;)\s*/).map((s) => s.trim()).filter(Boolean);
  if (segments.length === 0) return false;
  const safeSimple = new Set([
    "ls", "dir", "cat", "head", "tail", "wc", "find", "rg", "grep", "egrep", "fgrep",
    "pwd", "echo", "stat", "file", "tree", "which", "where", "type", "sort", "uniq", "cut", "tr",
    "uname", "sw_vers", "basename", "dirname", "realpath", "readlink",
    "get-content", "get-childitem", "select-string", "test-path", "true",
  ]);
  const safeGitSubs = new Set([
    "status", "diff", "log", "show", "rev-parse", "rev-list", "ls-files", "ls-tree", "blame",
    "describe", "shortlog", "grep", "merge-base", "cat-file", "for-each-ref", "name-rev",
  ]);
  for (const seg of segments) {
    const tokens = seg.match(/(?:"[^"]*"|'[^']*'|\S+)/g) || [];
    if (tokens.length === 0) return false;
    const head = tokens[0].toLowerCase().replace(/^.*[/\\]/, "").replace(/\.exe$/i, "");
    if (safeSimple.has(head)) continue;
    if (head === "git") {
      let idx = 1;
      while (idx < tokens.length) {
        const t = tokens[idx];
        if (t === "-C" || t === "--git-dir" || t === "--work-tree" || t === "-c") { idx += 2; continue; }
        if (t.startsWith("-")) { idx++; continue; }
        break;
      }
      const sub = (tokens[idx] || "").toLowerCase();
      if (safeGitSubs.has(sub)) continue;
      if (sub === "branch") {
        const rest = tokens.slice(idx + 1).join(" ");
        if (!/(?:^|\s)(?:-[dDmM]|--delete|--move|--copy)\b/.test(rest)) continue;
      }
      if (sub === "config") {
        const rest = tokens.slice(idx + 1).join(" ");
        if (/(?:--get|--list|-l)\b/.test(rest)) continue;
      }
      return false;
    }
    return false;
  }
  return true;
}

export function isDangerousGitCommand(cmd) {
  const raw = String(cmd || "");
  if (!raw) return false;
  return /\bgit\s+(?:(?:-C\s+\S+|--no-pager|--git-dir\s+\S+|-c\s+\S+)\s+)*(?:push\b|reset\s+--hard\b|checkout\s+--\b|clean\s+-[a-zA-Z]*f)/i.test(raw);
}

export function decideAcpPermission(params, activeMode) {
  const options = Array.isArray(params && params.options) ? params.options : [];
  const allowOpt = options.find((o) => o && (o.optionId === "allow" || o.kind === "allow_once")) || options.find((o) => o && o.optionId === "allow_always");
  const rejectOpt = options.find((o) => o && (o.optionId === "reject" || o.optionId === "deny" || o.kind === "reject_once"));
  const allowId = (allowOpt && allowOpt.optionId) || "allow";
  const rejectId = (rejectOpt && rejectOpt.optionId) || "reject";

  const tc = (params && params.toolCall) || {};
  const meta = (tc._meta && typeof tc._meta === "object") ? tc._meta : {};
  const toolName = String(meta["codebuddy.ai/toolName"] || tc.name || tc.title || "").trim();
  const rawInput = (tc.rawInput && typeof tc.rawInput === "object") ? tc.rawInput : {};
  const cmd = String(rawInput.command || rawInput.CommandLine || rawInput.cmd || "").trim();

  if (/^(?:AskUserQuestion|ExitPlanMode)$/i.test(toolName)) {
    return { allow: false, optionId: rejectId, toolName, reason: "non_interactive_reject_" + toolName };
  }

  if (String(activeMode || "").toLowerCase() === "plan") {
    if (/^(?:read|read_file|view_file|glob|grep|ls|list_dir|search|find_by_name|grep_search|web_fetch|web_search)$/i.test(toolName)) {
      return { allow: true, optionId: allowId, toolName, reason: "plan_readonly_tool" };
    }
    if (/^(?:bash|shell|exec|terminal|command|run_command|powershell|execute_command)$/i.test(toolName) || (cmd && !/write|edit|patch|delete/i.test(toolName))) {
      if (isSafeReadOnlyBashCommand(cmd)) {
        return { allow: true, optionId: allowId, toolName, reason: "plan_readonly_bash" };
      }
      return { allow: false, optionId: rejectId, toolName, reason: "plan_mutating_bash_denied" };
    }
    return { allow: false, optionId: rejectId, toolName, reason: "plan_write_tool_denied" };
  }

  if (cmd && process.env.WORKBUDDY_ALLOW_DANGEROUS_GIT !== "1" && isDangerousGitCommand(cmd)) {
    return { allow: false, optionId: rejectId, toolName, reason: "dangerous_git_denied" };
  }
  return { allow: true, optionId: allowId, toolName, reason: "execute_auto_allow" };
}

function acpRpc(port, password, connId, rpcObj, opts = {}) {
  const timeoutMs = opts.timeoutMs || 60000;
  const onEvent = typeof opts.onEvent === "function" ? opts.onEvent : null;
  const onServerRequest = typeof opts.onServerRequest === "function" ? opts.onServerRequest : null;
  return new Promise((resolve) => {
    const payload = Buffer.from(JSON.stringify(rpcObj), "utf8");
    let rpcResult = null;
    let stopReason = "unknown";
    let transportError = "";
    const req = http.request(
      {
        host: "127.0.0.1",
        port: port,
        path: "/api/v1/acp",
        method: "POST",
        headers: {
          Authorization: "Bearer " + password,
          "x-codebuddy-request": "1",
          "acp-connection-id": connId,
          "Content-Type": "application/json",
          Accept: "application/json, text/event-stream",
          "Content-Length": payload.length,
        },
      },
      (res) => {
        const ct = String(res.headers["content-type"] || "");
        const timer = setTimeout(() => {
          stopReason = "timeout";
          try { req.destroy(new Error("acp rpc timeout")); } catch (_) {}
        }, timeoutMs);

        if (ct.includes("text/event-stream")) {
          let buf = "";
          let curEv = "";
          res.setEncoding("utf8");
          res.on("data", (chunk) => {
            buf += chunk;
            let idx;
            while ((idx = buf.indexOf("\n")) >= 0) {
              const line = buf.slice(0, idx).replace(/\r$/, "");
              buf = buf.slice(idx + 1);
              if (line.startsWith("event:")) {
                curEv = line.slice(6).trim();
              } else if (line.startsWith("data:")) {
                const raw = line.slice(5).trim();
                if (raw) {
                  try {
                    const obj = JSON.parse(raw);
                    if (obj.id !== undefined && String(obj.id) === String(rpcObj.id) && !obj.method) {
                      rpcResult = obj;
                    } else if (obj.id !== undefined && typeof obj.method === "string") {
                      if (onServerRequest) {
                        Promise.resolve(onServerRequest(obj)).catch(() => {});
                      }
                    } else if (onEvent) {
                      onEvent(curEv || "message", obj);
                    }
                  } catch (_) {}
                }
              } else if (line === "") {
                curEv = "";
              }
            }
          });
          res.on("end", () => {
            clearTimeout(timer);
            if (stopReason === "unknown") stopReason = "done";
            resolve({ status: res.statusCode, rpcResult, stopReason, transportError });
          });
          res.on("error", (e) => {
            clearTimeout(timer);
            transportError = String(e.message || e);
            if (stopReason === "unknown") stopReason = "stream_error";
            resolve({ status: res.statusCode, rpcResult, stopReason, transportError });
          });
        } else {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            clearTimeout(timer);
            const text = Buffer.concat(chunks).toString("utf8");
            try { rpcResult = JSON.parse(text); } catch (_) {}
            if (stopReason === "unknown") stopReason = "done";
            resolve({ status: res.statusCode, rpcResult, raw: text, stopReason, transportError });
          });
          res.on("error", (e) => {
            clearTimeout(timer);
            transportError = String(e.message || e);
            resolve({ status: res.statusCode, rpcResult, stopReason: "stream_error", transportError });
          });
        }
      }
    );
    req.on("error", (e) => {
      transportError = String(e.message || e);
      resolve({ status: 0, rpcResult, stopReason: stopReason === "timeout" ? "timeout" : "transport_error", transportError });
    });
    req.write(payload);
    req.end();
  });
}

function isRpcAuthError(rpcResult) {
  if (!rpcResult || !rpcResult.error) return false;
  const msg = String(rpcResult.error.message || "") + " " + JSON.stringify(rpcResult.error.data || "");
  return /AuthenticationRequiredError|Authentication required|请(先)?登录|\/login|not authenticated|unauthorized/i.test(msg);
}

function isRpcWriterOccupied(rpcResult) {
  if (!rpcResult || !rpcResult.error) return false;
  const data = rpcResult.error.data;
  if (data && data.reason === "writer_occupied") return true;
  return /writer_occupied|already has an active writer/i.test(String(rpcResult.error.message || ""));
}

function rpcErrText(res) {
  if (!res) return "no response";
  if (res.rpcResult && res.rpcResult.error) {
    const e = res.rpcResult.error;
    const det = e.data && typeof e.data === "object" ? (e.data.details || JSON.stringify(e.data)) : (e.data || "");
    return [e.message || "rpc error", det].filter(Boolean).join(": ");
  }
  if (res.transportError) return res.transportError;
  if (res.status && res.status !== 200) return "http " + res.status;
  return "";
}

export function cleanDialogueText(role, rawText) {
  let txt = String(rawText || "").replace(/\r\n/g, "\n").trim();
  if (!txt) return "";
  txt = txt.replace(/<system-reminder\b[^>]*(?:\/>\s*|>[\s\S]*?<\/system-reminder>\s*)/gi, "").trim();
  if (role === "user") {
    const uqMatches = [...txt.matchAll(/<user_query>([\s\S]*?)<\/user_query>/gi)];
    if (uqMatches.length > 0) {
      txt = uqMatches.map((m) => String(m[1] || "").trim()).filter(Boolean).join("\n").trim();
    }
    txt = txt.replace(/<image_local_path>[\s\S]*?<\/image_local_path>/gi, "").trim();
    if (txt.startsWith("You are the Principal Software Engineer")) {
      const marker = "\nSpecification follows:\n---";
      const idx = txt.indexOf(marker);
      if (idx >= 0) {
        txt = txt.slice(idx + marker.length).trim();
      } else {
        const idx2 = txt.indexOf("Specification follows:");
        if (idx2 >= 0) txt = txt.slice(idx2 + "Specification follows:".length).replace(/^[\s-]+/, "").trim();
      }
    }
    const curMarker = "\n---\n当前任务：\n";
    const curIdx = txt.indexOf(curMarker);
    if (curIdx >= 0) {
      txt = txt.slice(curIdx + curMarker.length).trim();
    }
  }
  return txt.trim();
}

export function turnFingerprint(role, cleanText) {
  const norm = String(cleanText || "").replace(/\s+/g, " ").trim().toLowerCase();
  if (!norm) return "";
  return String(role || "") + ":" + norm.slice(0, 200);
}

function findSessionJsonlPath(sessionId, cwd) {
  if (!sessionId) return "";
  const roots = [];
  if (process.env.WORKBUDDY_DESKTOP_PROJECTS_DIR) roots.push(process.env.WORKBUDDY_DESKTOP_PROJECTS_DIR);
  roots.push(path.join(wbConfigDir(), "projects"));
  roots.push(path.join(cbHomeDir(), "projects"));

  const slugRaw = String(cwd || "").replace(/[:\\/]+/g, "-").replace(/^-+|-+$/g, "");
  const slugLow = slugRaw.length > 0 ? slugRaw[0].toLowerCase() + slugRaw.slice(1) : slugRaw;
  const slugAllLow = slugRaw.toLowerCase();
  const slugs = Array.from(new Set([slugLow, slugRaw, slugAllLow].filter(Boolean)));

  const seenRoots = new Set();
  for (const root of roots) {
    if (!root) continue;
    const normRoot = path.resolve(root).toLowerCase();
    if (seenRoots.has(normRoot)) continue;
    seenRoots.add(normRoot);
    if (!fs.existsSync(root)) continue;

    for (const s of slugs) {
      const candidate = path.join(root, s, sessionId + ".jsonl");
      if (fs.existsSync(candidate)) return candidate;
    }
    try {
      for (const ent of fs.readdirSync(root, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const candidate = path.join(root, ent.name, sessionId + ".jsonl");
        if (fs.existsSync(candidate)) return candidate;
      }
    } catch (_) {}
  }
  return "";
}

export function readDiskDialogueTurns(jsonlPath) {
  if (!jsonlPath || !fs.existsSync(jsonlPath)) return [];
  let raw = "";
  try {
    raw = fs.readFileSync(jsonlPath, "utf8");
  } catch (_) {
    return [];
  }
  const turns = [];
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!line || !line.startsWith("{")) continue;
    let obj;
    try { obj = JSON.parse(line); } catch (_) { continue; }
    if (obj.type !== "message") continue;
    const role = obj.role || (obj.message && obj.message.role) || "";
    if (role !== "user" && role !== "assistant") continue;
    const blocks = Array.isArray(obj.content)
      ? obj.content
      : (obj.message && Array.isArray(obj.message.content) ? obj.message.content : (typeof obj.content === "string" ? [obj.content] : []));
    const parts = [];
    for (const b of blocks) {
      if (!b) continue;
      if (typeof b === "string") parts.push(b);
      else if ((b.type === "text" || b.type === "input_text" || b.type === "output_text") && typeof b.text === "string") parts.push(b.text);
      else if (typeof b.text === "string" && !b.type) parts.push(b.text);
    }
    const clean = cleanDialogueText(role, parts.join("\n"));
    if (!clean) continue;
    turns.push({
      lineNo: i + 1,
      role,
      text: clean,
      fp: turnFingerprint(role, clean),
      ts: obj.timestamp || 0,
    });
  }
  return turns;
}

export function computeMissingExternalTurns(diskTurns, replayedTurns, alreadySyncedLineNos) {
  if (!Array.isArray(diskTurns) || diskTurns.length === 0) return [];
  const syncedSet = new Set(Array.isArray(alreadySyncedLineNos) ? alreadySyncedLineNos : []);
  const replayNormsByRole = { user: [], assistant: [] };
  const replayCounts = new Map();

  for (const rt of Array.isArray(replayedTurns) ? replayedTurns : []) {
    const clean = cleanDialogueText(rt.role, rt.text);
    if (!clean) continue;
    const fp = turnFingerprint(rt.role, clean);
    if (!fp) continue;
    replayCounts.set(fp, (replayCounts.get(fp) || 0) + 1);
    const norm = clean.replace(/\s+/g, " ").trim().toLowerCase();
    if (replayNormsByRole[rt.role]) replayNormsByRole[rt.role].push(norm);
  }

  const missing = [];
  for (const dt of diskTurns) {
    if (syncedSet.has(dt.lineNo)) continue;
    const cnt = replayCounts.get(dt.fp) || 0;
    if (cnt > 0) {
      replayCounts.set(dt.fp, cnt - 1);
      continue;
    }
    const norm = dt.text.replace(/\s+/g, " ").trim().toLowerCase();
    const probe = norm.slice(0, 120);
    const roleList = replayNormsByRole[dt.role] || [];
    if (probe.length >= 16 && roleList.some((r) => r.includes(probe))) {
      continue;
    }
    missing.push(dt);
  }
  return missing;
}

export function buildExternalSyncReminder(missingTurns, maxTurns = 12, maxTotalChars = 6000) {
  if (!Array.isArray(missingTurns) || missingTurns.length === 0) return "";
  const slice = missingTurns.slice(-maxTurns);
  const lines = [
    '<system-reminder data-role="external-desktop-sync">',
    "The following turns were appended to this same session externally (for example, in WorkBuddy Desktop) after this gateway cached an earlier in-memory snapshot. Treat them as true chronological history of this conversation:",
  ];
  let used = 0;
  for (const t of slice) {
    const label = t.role === "user" ? "[User]" : "[Assistant]";
    const clamped = t.text.length > 1200 ? (t.text.slice(0, 1200) + "…") : t.text;
    if (used + clamped.length > maxTotalChars && lines.length > 2) break;
    used += clamped.length;
    lines.push(`${label}: ${clamped}`);
  }
  lines.push("</system-reminder>");
  return lines.join("\n");
}

function externalSyncStatePath() {
  return path.join(stateRootDir(), "gateways", "external-sync-state.json");
}

function readExternalSyncLines(gatewayPid, sessionId) {
  if (!gatewayPid || !sessionId) return [];
  try {
    const data = JSON.parse(fs.readFileSync(externalSyncStatePath(), "utf8"));
    const entry = data && data[`${gatewayPid}:${sessionId}`];
    return Array.isArray(entry && entry.lineNos) ? entry.lineNos : [];
  } catch (_) {
    return [];
  }
}

function recordExternalSyncLines(gatewayPid, sessionId, newLineNos) {
  if (!gatewayPid || !sessionId || !Array.isArray(newLineNos) || newLineNos.length === 0) return;
  const fp = externalSyncStatePath();
  let data = {};
  try { data = JSON.parse(fs.readFileSync(fp, "utf8")) || {}; } catch (_) { data = {}; }
  const now = Date.now();
  const maxAgeMs = 7 * 24 * 3600 * 1000;
  for (const k of Object.keys(data)) {
    if (!data[k] || (now - (data[k].updatedAt || 0)) > maxAgeMs) delete data[k];
  }
  const key = `${gatewayPid}:${sessionId}`;
  const prev = Array.isArray(data[key] && data[key].lineNos) ? data[key].lineNos : [];
  const merged = Array.from(new Set([...prev, ...newLineNos])).slice(-400);
  data[key] = { lineNos: merged, updatedAt: now };
  try { writeJsonAtomic(fp, data); } catch (_) {}
}

/**
 * 写锁被占用时尝试 ACP 队列投递（session/enqueue_followup -> session/enqueue_message）。
 * 若队列受理，轮询该会话 .jsonl 等待排队回合落地并返回最终回复。
 */
async function tryAcpQueueOnLock({ port, password, connId, sessionId, cwd, promptBlocks, outFile, writeEv, timeoutMs, startedAt }) {
  const jsonlPath = findSessionJsonlPath(sessionId, cwd);
  const baseTurns = jsonlPath ? readDiskDialogueTurns(jsonlPath) : [];
  const baseMaxLine = baseTurns.length > 0 ? baseTurns[baseTurns.length - 1].lineNo : 0;

  // 先尝试 followOnlyAccept 挂载（部分版本需要连接上下文先绑定 sessionId）
  await acpRpc(port, password, connId, {
    jsonrpc: "2.0",
    id: "load-follow-1",
    method: "session/load",
    params: { sessionId, cwd, mcpServers: [], _meta: { "codebuddy.ai/followOnlyAccept": true, "codebuddy.ai/suppressReplay": true } },
  }, { timeoutMs: 10000 });

  const nonce = "wbq-" + Date.now().toString(36) + "-" + Math.random().toString(16).slice(2, 6);
  const taggedBlocks = promptBlocks.map((b, idx) =>
    idx === 0 && b.type === "text"
      ? { type: "text", text: `<system-reminder data-role="queue-nonce">${nonce}</system-reminder>\n${b.text}` }
      : b
  );

  let queuedVia = "";
  for (const method of ["session/enqueue_followup", "session/enqueue_message"]) {
    const qRes = await acpRpc(port, password, connId, {
      jsonrpc: "2.0",
      id: "queue-" + method,
      method,
      params: { sessionId, contentBlocks: taggedBlocks },
    }, { timeoutMs: 12000 });
    if (qRes.status === 200 && qRes.rpcResult && !qRes.rpcResult.error) {
      queuedVia = method;
      break;
    }
  }
  if (!queuedVia) {
    return { queued: false };
  }

  writeEv("meta", { sessionId, protocol: "acp_queue", queuedVia, cwd });
  const deadline = Date.now() + Math.min(timeoutMs, 600000);
  const pollMs = Math.max(200, Number(process.env.WORKBUDDY_QUEUE_POLL_MS || 800));
  let matchedUserLine = 0;
  let lastAssistantText = "";
  let stablePolls = 0;

  while (Date.now() < deadline) {
    const fp = jsonlPath || findSessionJsonlPath(sessionId, cwd);
    if (fp && fs.existsSync(fp)) {
      const raw = fs.readFileSync(fp, "utf8");
      const lines = raw.split(/\r?\n/);
      for (let i = baseMaxLine; i < lines.length; i++) {
        const ln = lines[i];
        if (!ln || !ln.startsWith("{")) continue;
        if (!matchedUserLine && ln.includes(nonce)) {
          matchedUserLine = i + 1;
          continue;
        }
        if (matchedUserLine && i + 1 > matchedUserLine) {
          try {
            const obj = JSON.parse(ln);
            if (obj.type === "message" && (obj.role === "assistant" || (obj.message && obj.message.role === "assistant"))) {
              const blocks = Array.isArray(obj.content) ? obj.content : ((obj.message && obj.message.content) || []);
              const txt = blocks
                .map((b) => (typeof b === "string" ? b : (b && typeof b.text === "string" ? b.text : "")))
                .join("\n")
                .trim();
              if (txt) {
                if (txt === lastAssistantText) stablePolls++;
                else {
                  lastAssistantText = txt;
                  stablePolls = 0;
                }
              }
            }
          } catch {}
        }
      }
      if (matchedUserLine && lastAssistantText && stablePolls >= 2) {
        if (outFile) fs.writeFileSync(outFile, lastAssistantText, "utf8");
        writeEv("message", { version: "1.0", status: "completed", content: { markdown: lastAssistantText }, agent: { sessionId } });
        writeEv("done", "{}");
        return {
          queued: true,
          result: {
            ok: true,
            runId: connId,
            protocol: "acp_queue",
            queuedVia,
            resumedInPlace: true,
            externalSyncedTurns: 0,
            stopReason: "end_turn",
            durationMs: Date.now() - startedAt,
            textLength: lastAssistantText.length,
            thinkingLength: 0,
            toolCalls: 0,
            sessionId,
            usage: null,
            errors: [],
            authRequired: false,
            transportError: "",
            out: outFile || "",
          },
        };
      }
    }
    await sleep(pollMs);
  }
  return {
    queued: true,
    result: {
      ok: false,
      code: "QUEUE_TIMEOUT",
      error: "Queued prompt timed out waiting for completion on session " + sessionId,
      runId: connId,
      protocol: "acp_queue",
      queuedVia,
      sessionId,
      durationMs: Date.now() - startedAt,
      out: outFile || "",
    },
  };
}

async function applySessionConfigWithValidation(port, password, connId, sessionId, desired) {
  const applied = { model: "", effort: "", contextWindow: "", mode: "" };
  const warnings = [];

  if (desired.model) {
    const r = await acpRpc(port, password, connId, {
      jsonrpc: "2.0",
      id: "cfg-model",
      method: "session/set_model",
      params: { sessionId, modelId: desired.model },
    }, { timeoutMs: 15000 });
    const err = rpcErrText(r);
    if (err) {
      warnings.push(`model=${desired.model} 未生效（${err}）`);
    } else {
      applied.model = (r.rpcResult && r.rpcResult.result && r.rpcResult.result.modelId) || desired.model;
    }
  }

  if (desired.effort) {
    const r = await acpRpc(port, password, connId, {
      jsonrpc: "2.0",
      id: "cfg-effort",
      method: "session/set_config_option",
      params: { sessionId, configId: "thought_level", value: desired.effort },
    }, { timeoutMs: 15000 });
    captureCapabilitiesFromAcpResult(r.rpcResult);
    const err = rpcErrText(r);
    if (err) {
      // 某些模型（如 glm-5.3-flash）仅支持 enabled/disabled 开关，自动平滑降级为 enabled 并告知警告
      if (desired.effort !== "disabled" && desired.effort !== "enabled") {
        const fb = await acpRpc(port, password, connId, {
          jsonrpc: "2.0",
          id: "cfg-effort-fb",
          method: "session/set_config_option",
          params: { sessionId, configId: "thought_level", value: "enabled" },
        }, { timeoutMs: 15000 });
        if (!rpcErrText(fb)) {
          applied.effort = "enabled";
          warnings.push(`思考深度 ${desired.effort} 不受当前模型支持，已自动回退为 enabled（${err}）`);
        } else {
          warnings.push(`thought_level=${desired.effort} 未生效（${err}）`);
        }
      } else {
        warnings.push(`thought_level=${desired.effort} 未生效（${err}）`);
      }
    } else {
      applied.effort = desired.effort;
    }
  }

  if (desired.contextWindow) {
    const r = await acpRpc(port, password, connId, {
      jsonrpc: "2.0",
      id: "cfg-ctx",
      method: "session/set_config_option",
      params: { sessionId, configId: "context_window", value: desired.contextWindow },
    }, { timeoutMs: 15000 });
    captureCapabilitiesFromAcpResult(r.rpcResult);
    const err = rpcErrText(r);
    if (err) {
      warnings.push(`context_window=${desired.contextWindow} 不受当前模型支持，沿用默认窗口（${err}）`);
    } else {
      applied.contextWindow = desired.contextWindow;
    }
  }

  if (desired.mode) {
    const r = await acpRpc(port, password, connId, {
      jsonrpc: "2.0",
      id: "cfg-mode",
      method: "session/set_config_option",
      params: { sessionId, configId: "mode", value: desired.mode },
    }, { timeoutMs: 15000 });
    const err = rpcErrText(r);
    if (err) {
      // 兼容旧版 session/set_mode
      const fb = await acpRpc(port, password, connId, {
        jsonrpc: "2.0",
        id: "cfg-mode-fb",
        method: "session/set_mode",
        params: { sessionId, modeId: desired.mode },
      }, { timeoutMs: 15000 });
      if (!rpcErrText(fb)) {
        applied.mode = desired.mode;
      } else {
        warnings.push(`mode=${desired.mode} 未生效（${err}）`);
      }
    } else {
      applied.mode = desired.mode;
    }
  }

  return { applied, warnings };
}

export function createCreditAccumulator() {
  return { reqCreditsMax: new Map(), creditByMsgId: new Map(), lastCostAmount: 0 };
}

export function ingestUsageUpdateCredit(acc, upd) {
  if (!acc || !upd || typeof upd !== "object") return;
  const meta = upd._meta && typeof upd._meta === "object" ? upd._meta : null;
  const rawU = upd.usage || (meta && meta.usage) || null;
  // 1) 优先采集 5.13+ 服务端直接汇总好的 requestCredits（按 reqId 取最大值，绝不被后续不带 requestCredits 的单步事件覆写！）
  if (meta && meta["codebuddy.ai/requestCredits"] && typeof meta["codebuddy.ai/requestCredits"] === "object") {
    for (const [k, v] of Object.entries(meta["codebuddy.ai/requestCredits"])) {
      const n = Number(v);
      if (k && Number.isFinite(n) && n > 0) {
        acc.reqCreditsMax.set(k, Math.max(acc.reqCreditsMax.get(k) || 0, n));
      }
    }
  }
  // 2) 同时按唯一 messageId 累加单步模型调用积分作为兜底校验
  const msgId = String((meta && (meta["codebuddy.ai/messageId"] || meta["codebuddy.ai/modelRequestId"])) || "").trim();
  const stepCredit = Number((rawU && rawU.credit) ?? (upd.cost && upd.cost.amount) ?? 0);
  if (msgId && Number.isFinite(stepCredit) && stepCredit > 0) {
    acc.creditByMsgId.set(msgId, Math.max(acc.creditByMsgId.get(msgId) || 0, stepCredit));
  }
  if (upd.cost && typeof upd.cost.amount === "number" && Number.isFinite(upd.cost.amount) && upd.cost.amount > 0) {
    acc.lastCostAmount = Math.max(acc.lastCostAmount, upd.cost.amount);
  }
}

export function finalizeAccumulatedCredit(acc) {
  if (!acc) return 0;
  let fromReq = 0;
  for (const v of acc.reqCreditsMax.values()) fromReq += v;
  let fromMsg = 0;
  for (const v of acc.creditByMsgId.values()) fromMsg += v;
  const total = Math.max(fromReq, fromMsg, acc.lastCostAmount || 0);
  return Math.round(total * 100) / 100;
}

export function formatHeartbeatLine(state, nowMs = Date.now()) {
  const startedAt = Number(state && state.startedAt) || nowMs;
  const lastActivityAt = Number(state && state.lastActivityAt) || startedAt;
  const elapsedSec = Math.max(0, Math.round((nowMs - startedAt) / 1000));
  const idleSec = Math.max(0, Math.round((nowMs - lastActivityAt) / 1000));
  const elapsedStr = elapsedSec >= 60
    ? `${Math.floor(elapsedSec / 60)}m${String(elapsedSec % 60).padStart(2, "0")}s`
    : `${elapsedSec}s`;
  const thoughts = Number((state && state.thoughtTurns) || 0);
  const tools = Number((state && state.toolCalls) || 0);
  const textChars = Number((state && state.textChars) || 0);
  const credit = Number((state && state.credit) || 0);
  const lastTool = String((state && state.lastTool) || "").trim();
  const parts = [`思考 ${thoughts}`, `工具 ${tools}`];
  if (textChars > 0) parts.push(`输出 ${textChars} 字`);
  if (credit > 0) parts.push(`累计 ${credit} 积分`);
  let tail = "";
  if (idleSec >= 60) {
    tail = ` | 静默 ${idleSec}s`;
  } else if (lastTool) {
    tail = ` | 最近: ${lastTool} (${idleSec}s 前)`;
  }
  return `==> [WorkBuddy] 运行中 ${elapsedStr} | ${parts.join(" · ")}${tail}`;
}

async function acpRunCore(args) {
  const port = Number(args.port);
  const password = args.password;
  const textFile = args["text-file"];
  const eventsFile = args.events;
  const outFile = args.out;
  const timeoutMs = Number(args["timeout-ms"] || DEFAULTS.timeoutMs);
  const cached = readGatewayCache(port);
  const cwd = args.cwd || (cached && cached.cwd) || process.cwd();
  const reqSessionId = typeof args.session === "string" ? args.session.trim() : "";
  const model = typeof args.model === "string" ? args.model.trim() : "";
  const effort = typeof args.effort === "string" ? args.effort.trim() : "";
  const mode = typeof args.mode === "string" ? args.mode.trim() : "";
  const rawCw = Number(args["context-window"] || 0);
  const contextWindow = Number.isSafeInteger(rawCw) && rawCw > 0 ? String(rawCw) : "";
  const imagePaths = Array.isArray(args.images) ? args.images : [];
  const allowQueueOnLock = !args["no-queue-on-lock"] && process.env.WORKBUDDY_QUEUE_ON_LOCK !== "0";

  if (!textFile || !fs.existsSync(textFile)) fail("BAD_INPUT", "text file not found: " + textFile, {}, 2);
  const prompt = fs.readFileSync(textFile, "utf8");

  // 提前校验全部 --image 附件（fail-closed，绝不静默丢图）
  const imgCheck = buildPromptContentBlocks(prompt, imagePaths);
  if (!imgCheck.ok) {
    fail(imgCheck.code, imgCheck.error, {}, 2);
  }

  const startedAt = Date.now();
  const evStream = eventsFile ? fs.createWriteStream(eventsFile, { flags: "w" }) : null;
  const writeEv = (event, data) => {
    if (!evStream) return;
    try {
      evStream.write(JSON.stringify({ event: event || "message", data: typeof data === "string" ? data : JSON.stringify(data), ts: Date.now() }) + "\n");
    } catch (_) {}
  };

  const conn = await acpConnect(port, password, 10000);
  if (conn.status !== 200 || !conn.connectionId) {
    await waitStreamEnd(evStream);
    fail("ACP_CONNECT_FAILED", conn.error || ("acp connect failed (status " + conn.status + ")"), { raw: conn.text });
  }
  const connId = conn.connectionId;

  const initRes = await acpRpc(port, password, connId, {
    jsonrpc: "2.0",
    id: "init-1",
    method: "initialize",
    params: { protocolVersion: 1, capabilities: {}, clientInfo: { name: "antigravity-workbuddy", version: "0.4.0" } },
  }, { timeoutMs: 15000 });
  if (initRes.status !== 200 || !initRes.rpcResult || initRes.rpcResult.error) {
    await waitStreamEnd(evStream);
    const errMsg = (initRes.rpcResult && initRes.rpcResult.error && initRes.rpcResult.error.message) || initRes.transportError || "initialize failed";
    fail("ACP_INIT_FAILED", errMsg, { status: initRes.status });
  }

  let sessionId = reqSessionId;
  let resumedInPlace = false;
  const replayedTurns = [];
  let replayBreak = true;
  let lastReplayMsgId = "";
  const pushReplayChunk = (role, text, msgId) => {
    if (!text) return;
    const last = replayedTurns[replayedTurns.length - 1];
    const sameMsg = !replayBreak && last && last.role === role && (!msgId || !lastReplayMsgId || msgId === lastReplayMsgId);
    if (sameMsg) {
      last.text += text;
    } else {
      replayedTurns.push({ role, text });
    }
    replayBreak = false;
    if (msgId) lastReplayMsgId = msgId;
  };

  if (reqSessionId) {
    const loadRes = await acpRpc(port, password, connId, {
      jsonrpc: "2.0",
      id: "load-1",
      method: "session/load",
      params: { sessionId: reqSessionId, cwd: cwd, mcpServers: [], takeWriter: true },
    }, {
      timeoutMs: 30000,
      onEvent: (_evName, obj) => {
        const upd = obj && obj.params && obj.params.update;
        if (!upd || typeof upd !== "object") return;
        const kind = upd.sessionUpdate || upd.type || "";
        const meta = upd._meta && typeof upd._meta === "object" ? upd._meta : null;
        const cbMeta = meta && typeof meta["codebuddy.ai"] === "object" ? meta["codebuddy.ai"] : null;
        const msgId = String(upd.messageId || (cbMeta && (cbMeta.messageId || cbMeta.message_id)) || "");
        const txt = (upd.content && typeof upd.content.text === "string" ? upd.content.text : "") || (typeof upd.text === "string" ? upd.text : "");
        if (kind === "user_message_chunk") pushReplayChunk("user", txt, msgId);
        else if (kind === "agent_message_chunk") pushReplayChunk("assistant", txt, msgId);
        else if (kind === "tool_call" || upd.toolCall) { replayBreak = true; lastReplayMsgId = ""; }
      },
    });

    if (isRpcAuthError(loadRes.rpcResult)) {
      await waitStreamEnd(evStream);
      return {
        ok: false, code: "AUTH_REQUIRED", error: "WorkBuddy account not signed in (ACP session/load rejected)",
        hint: "HINT_AUTH_REQUIRED", authRequired: true, runId: connId, stopReason: "auth_required",
        durationMs: Date.now() - startedAt, textLength: 0, thinkingLength: 0, toolCalls: 0,
        sessionId: reqSessionId, resumedInPlace: false, protocol: "acp", out: outFile || "",
      };
    }
    if (isRpcWriterOccupied(loadRes.rpcResult)) {
      if (allowQueueOnLock) {
        const qAttempt = await tryAcpQueueOnLock({
          port, password, connId, sessionId: reqSessionId, cwd,
          promptBlocks: imgCheck.blocks, outFile, writeEv, timeoutMs, startedAt,
        });
        if (qAttempt.queued) {
          await waitStreamEnd(evStream);
          return qAttempt.result;
        }
      }
      await waitStreamEnd(evStream);
      fail("WRITER_OCCUPIED", "WorkBuddy desktop holds an active writer on session " + reqSessionId, {
        hint: "HINT_WRITER_OCCUPIED",
        queueAttempted: allowQueueOnLock,
        sessionId: reqSessionId,
      }, 7);
    }
    if (loadRes.status === 200 && loadRes.rpcResult && !loadRes.rpcResult.error) {
      resumedInPlace = true;
      captureCapabilitiesFromAcpResult(loadRes.rpcResult);
    } else {
      sessionId = "";
    }
  }

  if (!sessionId) {
    const newRes = await acpRpc(port, password, connId, {
      jsonrpc: "2.0",
      id: "new-1",
      method: "session/new",
      params: { cwd: cwd, mcpServers: [] },
    }, { timeoutMs: 30000 });
    if (isRpcAuthError(newRes.rpcResult)) {
      await waitStreamEnd(evStream);
      return {
        ok: false, code: "AUTH_REQUIRED", error: "WorkBuddy account not signed in (ACP session/new rejected)",
        hint: "HINT_AUTH_REQUIRED", authRequired: true, runId: connId, stopReason: "auth_required",
        durationMs: Date.now() - startedAt, textLength: 0, thinkingLength: 0, toolCalls: 0,
        sessionId: "", resumedInPlace: false, protocol: "acp", out: outFile || "",
      };
    }
    if (newRes.status !== 200 || !newRes.rpcResult || newRes.rpcResult.error || !newRes.rpcResult.result || !newRes.rpcResult.result.sessionId) {
      await waitStreamEnd(evStream);
      const errMsg = (newRes.rpcResult && newRes.rpcResult.error && newRes.rpcResult.error.message) || newRes.transportError || "session/new failed";
      fail("ACP_SESSION_FAILED", errMsg, { status: newRes.status });
    }
    captureCapabilitiesFromAcpResult(newRes.rpcResult);
    sessionId = String(newRes.rpcResult.result.sessionId);
  }

  // 动态热切模型 / 思考深度 / 上下文窗口 / 权限模式，并校验每个 RPC 返回
  const cfgOutcome = await applySessionConfigWithValidation(port, password, connId, sessionId, {
    model, effort, contextWindow, mode,
  });

  writeEv("meta", {
    sessionId,
    resumedInPlace,
    cwd,
    protocol: "acp",
    appliedConfig: cfgOutcome.applied,
    configWarnings: cfgOutcome.warnings,
    imagesAttached: imgCheck.attached.length,
  });

  // 感知桌面端中途插话
  let effectivePrompt = prompt;
  let syncedExternalLineNos = [];
  const gatewayPid = (cached && Number(cached.pid)) || 0;
  if (resumedInPlace && sessionId && process.env.WORKBUDDY_SYNC_EXTERNAL_TURNS !== "0") {
    try {
      const jsonlPath = findSessionJsonlPath(sessionId, cwd);
      if (jsonlPath) {
        const diskTurns = readDiskDialogueTurns(jsonlPath);
        const alreadySynced = readExternalSyncLines(gatewayPid, sessionId);
        const missingTurns = computeMissingExternalTurns(diskTurns, replayedTurns, alreadySynced);
        if (missingTurns.length > 0) {
          const reminder = buildExternalSyncReminder(missingTurns);
          if (reminder) {
            effectivePrompt = reminder + "\n\n" + prompt;
            syncedExternalLineNos = missingTurns.slice(-12).map((t) => t.lineNo);
          }
        }
      }
    } catch (_) {}
  }

  const finalBlocks = imgCheck.blocks.slice();
  finalBlocks[0] = { type: "text", text: effectivePrompt };

  const acc = {
    text: [],
    thinking: [],
    tools: [],
    toolCallIds: new Set(),
    errors: [],
    usage: null,
    creditAcc: createCreditAccumulator(),
    permissionDecisions: [],
    sessionId: sessionId,
    toolCalls: 0,
    thoughtTurns: 0,
    inThought: false,
    textChars: 0,
    lastTool: "",
    lastActivityAt: Date.now(),
  };
  const effectiveMode = cfgOutcome.applied.mode || mode || "acceptEdits";
  const hbRaw = Number(args["heartbeat-ms"] !== undefined ? args["heartbeat-ms"] : (process.env.WORKBUDDY_HEARTBEAT_MS || 0));
  const heartbeatMs = Number.isFinite(hbRaw) && hbRaw >= 1000 ? Math.min(hbRaw, 300000) : 0;
  let hbTimer = null;
  if (heartbeatMs > 0) {
    hbTimer = setInterval(() => {
      const line = formatHeartbeatLine({
        startedAt,
        lastActivityAt: acc.lastActivityAt,
        thoughtTurns: acc.thoughtTurns,
        toolCalls: acc.toolCallIds.size || acc.tools.length,
        textChars: acc.textChars,
        credit: finalizeAccumulatedCredit(acc.creditAcc),
        lastTool: acc.lastTool,
      });
      try { process.stderr.write(line + "\n"); } catch (_) {}
    }, heartbeatMs);
    if (typeof hbTimer.unref === "function") hbTimer.unref();
  }
  let promptRes;
  try {
    promptRes = await acpRpc(
      port,
      password,
      connId,
      {
        jsonrpc: "2.0",
        id: "prompt-1",
        method: "session/prompt",
        params: {
          sessionId: sessionId,
          prompt: finalBlocks,
        },
      },
      {
        timeoutMs: timeoutMs,
        onServerRequest: async (reqObj) => {
          acc.lastActivityAt = Date.now();
          const method = String(reqObj.method || "");
          if (/request_permission/i.test(method)) {
            const decision = decideAcpPermission(reqObj.params || {}, effectiveMode);
            acc.permissionDecisions.push({ method, toolName: decision.toolName, allow: decision.allow, optionId: decision.optionId, reason: decision.reason });
            writeEv("permission", { reqId: reqObj.id, method, ...decision });
            await acpSendResponse(port, password, connId, reqObj.id, {
              outcome: { outcome: "selected", optionId: decision.optionId },
            });
          } else {
            // 其他未知服务端请求返回 cancelled，防止流式通道无限期阻塞
            await acpSendResponse(port, password, connId, reqObj.id, { outcome: { outcome: "cancelled" } });
          }
        },
        onEvent: (evName, obj) => {
          const upd = obj && obj.params && obj.params.update;
          if (upd && typeof upd === "object") {
            const kind = upd.sessionUpdate || upd.type || "";
            if (kind === "agent_message_chunk") {
              const t = (upd.content && upd.content.text) || upd.text || "";
              if (t) {
                acc.inThought = false;
                acc.text.push(t);
                acc.textChars += t.length;
                acc.lastActivityAt = Date.now();
              }
            } else if (kind === "agent_thought_chunk" || kind === "agent_thought") {
              const t = (upd.content && upd.content.text) || upd.text || "";
              if (t) {
                if (!acc.inThought) {
                  acc.thoughtTurns++;
                  acc.inThought = true;
                }
                acc.thinking.push(t);
                acc.lastActivityAt = Date.now();
              }
            } else if (kind === "tool_call" || upd.toolCall) {
              acc.inThought = false;
              acc.lastActivityAt = Date.now();
              const tMeta = upd._meta && typeof upd._meta === "object" ? upd._meta : null;
              const tName = String((tMeta && tMeta["codebuddy.ai/toolName"]) || (upd.toolCall && upd.toolCall.name) || upd.title || upd.name || "tool").trim().slice(0, 32);
              if (tName) acc.lastTool = tName;
              const callId = upd.toolCallId || (upd.toolCall && upd.toolCall.id) || ("t-" + acc.tools.length);
              if (!acc.toolCallIds.has(callId)) {
                acc.toolCallIds.add(callId);
                acc.tools.push(upd);
              }
            } else if (kind === "usage_update") {
              acc.lastActivityAt = Date.now();
              const meta = upd._meta && typeof upd._meta === "object" ? upd._meta : null;
              const rawU = upd.usage || (meta && meta.usage) || null;
              if (rawU && typeof rawU === "object") {
                const inT = Number(rawU.inputTokens ?? rawU.prompt_tokens ?? 0);
                const outT = Number(rawU.outputTokens ?? rawU.completion_tokens ?? 0);
                const totT = Number(rawU.totalTokens ?? rawU.total_tokens ?? (inT + outT));
                const cacheT = Number(rawU.prompt_cache_hit_tokens ?? rawU.cachedReadTokens ?? 0);
                acc.usage = { inputTokens: inT, outputTokens: outT, totalTokens: totT, cachedTokens: cacheT };
              }
              ingestUsageUpdateCredit(acc.creditAcc, upd);
            } else if (kind === "model_update" && Array.isArray(upd.availableModels)) {
              captureCapabilitiesFromAcpResult({ result: { availableModels: upd.availableModels, currentModelId: upd.currentModelId } });
            }
            if (kind !== "session_info_update" && kind !== "available_commands_update") {
              writeEv(evName, obj);
            }
          }
        },
      }
    );
  } finally {
    if (hbTimer) clearInterval(hbTimer);
  }

  acc.toolCalls = acc.toolCallIds.size || acc.tools.length;
  const finalText = acc.text.join("");
  if (outFile) fs.writeFileSync(outFile, finalText, "utf8");

  const rpcErrAuth = isRpcAuthError(promptRes.rpcResult);
  const textAuth = detectAuthFailure(finalText, acc);
  const authRequired = rpcErrAuth || textAuth;

  if (finalText.trim()) {
    writeEv("message", {
      version: "1.0",
      status: authRequired ? "failed" : "completed",
      content: { markdown: finalText },
      agent: { sessionId: sessionId, toolCalls: acc.tools.map((t) => ({ name: (t.toolCall && t.toolCall.name) || t.title || t.name || "tool" })) },
    });
  }
  writeEv("done", "{}");
  await waitStreamEnd(evStream);

  const rpcStop = (promptRes.rpcResult && promptRes.rpcResult.result && promptRes.rpcResult.result.stopReason) || "";
  const hasRpcError = !!(promptRes.rpcResult && promptRes.rpcResult.error);
  if (hasRpcError) {
    acc.errors.push(String(promptRes.rpcResult.error.message || "rpc_error"));
  }
  const hasText = finalText.trim().length > 0;
  const ok = !authRequired && !hasRpcError && promptRes.status === 200 && promptRes.stopReason !== "timeout" && hasText;
  if (ok && syncedExternalLineNos.length > 0 && gatewayPid && sessionId) {
    recordExternalSyncLines(gatewayPid, sessionId, syncedExternalLineNos);
  }

  const totalCredit = finalizeAccumulatedCredit(acc.creditAcc);

  const result = {
    ok,
    runId: connId,
    protocol: "acp",
    resumedInPlace,
    externalSyncedTurns: syncedExternalLineNos.length,
    imagesAttached: imgCheck.attached.length,
    appliedConfig: cfgOutcome.applied,
    configWarnings: cfgOutcome.warnings,
    permissionDecisions: acc.permissionDecisions,
    stopReason: rpcStop || promptRes.stopReason,
    durationMs: Date.now() - startedAt,
    textLength: finalText.length,
    thinkingLength: acc.thinking.join("").length,
    toolCalls: acc.toolCalls,
    sessionId,
    usage: acc.usage,
    credit: totalCredit,
    errors: acc.errors,
    authRequired,
    transportError: promptRes.transportError || "",
    out: outFile || "",
  };
  if (authRequired) {
    return Object.assign({ code: "AUTH_REQUIRED", error: "WorkBuddy account not signed in (model call rejected)", hint: "HINT_AUTH_REQUIRED" }, result);
  }
  return result;
}

async function cmdRun(args) {
  const result = args["legacy-runs"] ? await runCore(args) : await acpRunCore(args);
  emit(result);
  if (result.authRequired) process.exit(4);
  if (result.code === "WRITER_OCCUPIED") process.exit(7);
  if (!result.ok) process.exit(1);
}

function normalizeDesktopCwd(ws) {
  let p = String(ws || "").trim();
  if (!p) return "";
  try { p = path.resolve(p); } catch (_) {}
  p = p.replace(/\\/g, "/").replace(/\/+$/, "");
  if (/^[a-z]:/.test(p)) p = p[0].toUpperCase() + p.slice(1);
  return p;
}

function deriveTitleFromJsonl(sessionId, cwd) {
  const fp = findSessionJsonlPath(sessionId, cwd);
  if (fp && fs.existsSync(fp)) {
    try {
      const lines = fs.readFileSync(fp, "utf8").split(/\r?\n/);
      for (const line of lines) {
        if (!line.startsWith("{")) continue;
        const obj = JSON.parse(line);
        if (obj.type === "ai-title" && obj.aiTitle) return String(obj.aiTitle).trim().slice(0, 60);
        if (obj.type === "message" && obj.role === "user" && Array.isArray(obj.content)) {
          for (const b of obj.content) {
            if (b && typeof b.text === "string" && b.text.trim()) {
              const t = cleanDialogueText("user", b.text).replace(/\s+/g, " ").trim();
              if (t) return t.slice(0, 48);
            }
          }
        }
      }
    } catch (_) {}
  }
  return "Antigravity 协同任务";
}

function normalizeSpacePathKey(rawPath) {
  let s = String(rawPath || "").trim();
  if (!s) return "";
  s = s.replace(/\\/g, "/").replace(/\/+$/, "");
  if (!s) return "/";
  if (process.platform === "win32" || /^[a-zA-Z]:(?:\/|$)/.test(s)) {
    s = s.toLowerCase();
  }
  return s;
}

export function resolveSpaceIdForCwd(db, cwd, sessionCols) {
  const targetKey = normalizeSpacePathKey(cwd);
  if (!targetKey || !db) return null;
  const cols = sessionCols || new Set(db.prepare("PRAGMA table_info(sessions)").all().map((r) => String(r.name)));
  if (!cols.has("space_id")) return null;

  const tables = new Set(
    db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all().map((r) => String(r.name))
  );
  const activeSpaceIds = new Set();
  let totalSpacesCount = 0;

  // 1) 优先匹配 spaces 表的 primary_folder_path / create_folder_path
  if (tables.has("spaces")) {
    try {
      const cntRow = db.prepare("SELECT COUNT(*) AS c FROM spaces").get();
      totalSpacesCount = Number((cntRow && cntRow.c) || 0);
      const sCols = new Set(db.prepare("PRAGMA table_info(spaces)").all().map((r) => String(r.name)));
      if (sCols.has("id")) {
        const sel = ["id"];
        if (sCols.has("primary_folder_path")) sel.push("primary_folder_path");
        if (sCols.has("create_folder_path")) sel.push("create_folder_path");
        const whereParts = [];
        if (sCols.has("deleted_at")) whereParts.push("(deleted_at IS NULL OR deleted_at <= 0)");
        if (sCols.has("status")) whereParts.push("LOWER(COALESCE(status, 'active')) NOT IN ('deleted', 'archived')");
        const whereSql = whereParts.length ? `WHERE ${whereParts.join(" AND ")}` : "";
        const orderCandidates = ["last_activity_at", "updated_at", "created_at"].filter((c) => sCols.has(c));
        const orderSql = orderCandidates.length ? `ORDER BY COALESCE(${orderCandidates.join(", ")}, 0) DESC` : "";
        const rows = db.prepare(`SELECT ${sel.join(", ")} FROM spaces ${whereSql} ${orderSql}`).all();
        for (const r of rows) {
          const sid = String(r.id || "").trim();
          if (!sid) continue;
          activeSpaceIds.add(sid);
          const p1 = normalizeSpacePathKey(r.primary_folder_path);
          const p2 = normalizeSpacePathKey(r.create_folder_path);
          if ((p1 && p1 === targetKey) || (p2 && p2 === targetKey)) {
            return sid;
          }
        }
      }
    } catch (_) {}
  }

  // 2) 次选匹配 space_folders.path（spaces 非空时仅接受活跃分组）
  if (tables.has("space_folders")) {
    try {
      const fCols = new Set(db.prepare("PRAGMA table_info(space_folders)").all().map((r) => String(r.name)));
      if (fCols.has("space_id") && fCols.has("path")) {
        const orderSql = fCols.has("sort_order") ? "ORDER BY COALESCE(sort_order, 0) ASC" : "";
        const rows = db.prepare(`SELECT space_id, path FROM space_folders ${orderSql}`).all();
        for (const r of rows) {
          const sid = String(r.space_id || "").trim();
          if (!sid) continue;
          if (totalSpacesCount > 0 && !activeSpaceIds.has(sid)) continue;
          if (normalizeSpacePathKey(r.path) === targetKey) {
            return sid;
          }
        }
      }
    } catch (_) {}
  }

  // 3) 兜底：复用同 cwd 活跃会话的非空 space_id
  try {
    const whereParts = ["space_id IS NOT NULL", "space_id != ''"];
    if (cols.has("deleted_at")) whereParts.push("deleted_at IS NULL");
    const orderCandidates = ["last_activity_at", "updated_at", "created_at"].filter((c) => cols.has(c));
    const orderSql = orderCandidates.length ? `ORDER BY COALESCE(${orderCandidates.join(", ")}, 0) DESC` : "";
    const rows = db.prepare(`SELECT cwd, space_id FROM sessions WHERE ${whereParts.join(" AND ")} ${orderSql}`).all();
    for (const r of rows) {
      const sid = String(r.space_id || "").trim();
      if (!sid) continue;
      if (totalSpacesCount > 0 && !activeSpaceIds.has(sid)) continue;
      if (normalizeSpacePathKey(r.cwd) === targetKey) {
        return sid;
      }
    }
  } catch (_) {}

  return null;
}

export function isPlaygroundTimestampCwd(cwd) {
  const clean = String(cwd || "").trim().replace(/[\\/]+$/, "");
  return /[\\/]\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(clean);
}

async function cmdSyncDb(args) {
  if (process.env.WORKBUDDY_SYNC_DESKTOP_DB === "0") {
    emit({ ok: true, skipped: true, reason: "disabled_by_env" });
    return;
  }
  const sessionId = String(args.session || "").trim();
  const cwd = normalizeDesktopCwd(args.cwd || "");
  if (!sessionId || !cwd) fail("BAD_ARGS", "sync-db requires --session and --cwd", {}, 2);
  const dbPath = resolveDesktopDbPath(args.db);
  if (!fs.existsSync(dbPath)) {
    emit({ ok: true, skipped: true, reason: "db_missing", dbPath });
    return;
  }

  let DatabaseSync;
  try { ({ DatabaseSync } = await import("node:sqlite")); } catch (e) {
    emit({ ok: true, skipped: true, reason: "sqlite_unavailable", detail: String(e.message || e) });
    return;
  }

  const db = new DatabaseSync(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000;");
    const cols = new Set(db.prepare("PRAGMA table_info(sessions)").all().map((r) => String(r.name)));
    for (const reqCol of ["id", "cwd", "user_id", "title", "status", "created_at", "updated_at", "is_playground"]) {
      if (!cols.has(reqCol)) {
        emit({ ok: true, skipped: true, reason: "schema_mismatch", missing: reqCol });
        return;
      }
    }

    const now = Date.now();
    const isPlayground = isPlaygroundTimestampCwd(cwd) ? 1 : 0;
    const status = String(args.status || "completed").trim() || "completed";
    const model = typeof args.model === "string" ? args.model.trim() : "";
    const effort = typeof args.effort === "string" ? args.effort.trim() : "";
    const rawCw = Number(args["context-window"] || 0);
    const contextWindow = Number.isSafeInteger(rawCw) && rawCw > 0 ? rawCw : 0;
    const selectCols = ["id", "title", "deleted_at", "status"];
    if (cols.has("space_id")) selectCols.push("space_id");
    const existing = db.prepare(`SELECT ${selectCols.join(", ")} FROM sessions WHERE id = ?`).get(sessionId);

    if (existing) {
      if (existing.deleted_at !== null && existing.deleted_at !== undefined) {
        emit({ ok: true, skipped: true, reason: "session_deleted", sessionId, cwd });
        return;
      }
      const sets = ["updated_at = ?", "status = ?"];
      const vals = [now, status];
      if (cols.has("last_activity_at")) { sets.push("last_activity_at = ?"); vals.push(now); }
      if (cols.has("model") && model) { sets.push("model = ?"); vals.push(model); }
      if (cols.has("thought_level") && effort) { sets.push("thought_level = ?"); vals.push(effort); }
      if (cols.has("context_window") && contextWindow > 0) { sets.push("context_window = ?"); vals.push(contextWindow); }
      let effectiveSpaceId = cols.has("space_id") ? String(existing.space_id || "").trim() : "";
      if (!isPlayground && cols.has("space_id") && !effectiveSpaceId) {
        const resolvedSpaceId = resolveSpaceIdForCwd(db, cwd, cols);
        if (resolvedSpaceId) {
          sets.push("space_id = ?");
          vals.push(resolvedSpaceId);
          effectiveSpaceId = resolvedSpaceId;
        }
      }
      vals.push(sessionId);
      db.prepare(`UPDATE sessions SET ${sets.join(", ")} WHERE id = ?`).run(...vals);
      emit({ ok: true, action: "updated", sessionId, cwd, title: existing.title || "", spaceId: effectiveSpaceId || null, isPlayground: Boolean(isPlayground) });
      return;
    }

    const sample = db.prepare("SELECT user_id FROM sessions WHERE user_id IS NOT NULL AND user_id != '' ORDER BY updated_at DESC LIMIT 1").get();
    const userId = (sample && sample.user_id) || "local";
    const title = (typeof args.title === "string" && args.title.trim()) ? args.title.trim().slice(0, 60) : deriveTitleFromJsonl(sessionId, cwd);
    const resolvedSpaceId = isPlayground ? null : resolveSpaceIdForCwd(db, cwd, cols);

    const record = {
      id: sessionId,
      cwd: cwd,
      user_id: userId,
      title: title,
      custom_title: null,
      status: status,
      created_at: now,
      updated_at: now,
      last_activity_at: now,
      deleted_at: null,
      is_playground: isPlayground,
      source_mode: "craft",
      is_background_automation: null,
      mode: "craft",
      model: model || "deepseek-v4.1-flash",
      permission_mode: "fullAccess",
      use_sandbox_cli: 1,
      addon_selection: JSON.stringify({ version: 1, welcomeMode: isPlayground ? "working" : "coding", interactionMode: "craft", permissionMode: "fullAccess" }),
      context_window: contextWindow || 1000000,
      thought_level: effort || "high",
      transport: "local",
      unread: 0,
      space_id: resolvedSpaceId || null,
    };
    const insertCols = Object.keys(record).filter((k) => cols.has(k));
    const placeholders = insertCols.map(() => "?").join(", ");
    const values = insertCols.map((k) => record[k]);
    db.prepare(`INSERT OR IGNORE INTO sessions (${insertCols.join(", ")}) VALUES (${placeholders})`).run(...values);
    emit({ ok: true, action: "inserted", sessionId, cwd, title, spaceId: resolvedSpaceId || null, isPlayground: Boolean(isPlayground) });
  } catch (e) {
    emit({ ok: false, code: "SYNC_DB_FAILED", error: String(e.message || e) });
    process.exit(1);
  } finally {
    try { db.close(); } catch (_) {}
  }
}

async function cmdExcludedSessions(args) {
  const dbPath = resolveDesktopDbPath(args.db);
  if (!fs.existsSync(dbPath)) { emit({ ok: true, excluded: [] }); return; }
  let DatabaseSync;
  try { ({ DatabaseSync } = await import("node:sqlite")); } catch (e) {
    emit({ ok: true, excluded: [], skipped: true, reason: "sqlite_unavailable" });
    return;
  }
  let db = null;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    const rows = db.prepare(`
      SELECT id FROM sessions
      WHERE deleted_at IS NOT NULL
         OR LOWER(COALESCE(status, '')) = 'archived'
         OR COALESCE(is_background_automation, 0) = 1
    `).all();
    emit({ ok: true, excluded: rows.map((r) => String(r.id)) });
  } catch (e) {
    emit({ ok: true, excluded: [], error: String(e.message || e) });
  } finally {
    try { if (db) db.close(); } catch {}
  }
}

async function cmdAuthStatus(args) {
  const cli = resolveCli();
  const cliExists = Boolean(cli && fs.existsSync(cli));
  const cliRoot = cliExists ? path.dirname(path.dirname(path.resolve(cli))) : "";
  const hasLiteBundle = Boolean(cliRoot && fs.existsSync(path.join(cliRoot, "dist", "codebuddy-lite-wb.mjs")));
  const hasHeadlessBundle = Boolean(cliRoot && fs.existsSync(path.join(cliRoot, "dist", "codebuddy-headless.js")));
  const canPersist = supportsAuthFilePathOverride(cli);
  const authFile = resolveIsolatedAuthFile();
  const fileCheck = hasValidIsolatedAuthFile(authFile);
  const aliveGateways = Object.values(readAllGateways(true));

  let liveGwAuth = null;
  if (args.port && args.password) {
    const r = await api(Number(args.port), args.password, "/api/v1/auth/account/status", "GET", undefined, 5000);
    if (r.status === 200 && r.json && r.json.data) liveGwAuth = r.json.data;
  } else if (aliveGateways.length > 0) {
    const gw = aliveGateways[0];
    const r = await api(Number(gw.port), gw.password, "/api/v1/auth/account/status", "GET", undefined, 4000);
    if (r.status === 200 && r.json && r.json.data) liveGwAuth = r.json.data;
  }

  const liveAuthenticated = liveGwAuth ? Boolean(liveGwAuth.authenticated) : null;
  const loggedIn = liveAuthenticated !== null ? liveAuthenticated : Boolean(fileCheck.valid);
  const account = (liveGwAuth && liveGwAuth.account && (liveGwAuth.account.userName || liveGwAuth.account.userId)) || fileCheck.account || "";

  emit({
    ok: true,
    cliPath: cliExists ? path.resolve(cli) : "",
    cliExists,
    hasLiteBundle,
    hasHeadlessBundle,
    loggedIn,
    canPersist,
    authFile,
    authFileValid: Boolean(fileCheck.valid),
    authFileReason: fileCheck.reason || "",
    liveGatewayCount: aliveGateways.length,
    liveAuthenticated,
    account,
  });
}

async function cmdCapabilities(args) {
  const seen = new Set();
  const models = [];
  const addModel = (slug, name) => {
    const s = String(slug || "").trim();
    if (!s || seen.has(s)) return;
    seen.add(s);
    models.push({ slug: s, name: String(name || s).trim() });
  };

  // 1) live ACP capabilities cache
  try {
    const cap = JSON.parse(fs.readFileSync(capabilitiesPath(), "utf8"));
    for (const m of (cap.availableModels || [])) addModel(m.slug || m, m.name || m);
  } catch {}

  // 2) static resources/models.json
  try {
    const resPath = new URL("../resources/models.json", import.meta.url);
    const j = JSON.parse(fs.readFileSync(resPath, "utf8"));
    for (const m of (j.models || [])) addModel(m, m);
  } catch {}

  // 3) distinct models from workbuddy.db + projects snapshot
  const dbPath = resolveDesktopDbPath(args.db);
  const projects = [];
  if (fs.existsSync(dbPath)) {
    try {
      const { DatabaseSync } = await import("node:sqlite");
      const db = new DatabaseSync(dbPath, { readOnly: true });
      try {
        for (const r of db.prepare("SELECT DISTINCT model FROM sessions WHERE model IS NOT NULL AND model != ''").all()) {
          addModel(r.model, r.model);
        }
        const rows = db.prepare(`
          SELECT id, COALESCE(cwd, '') AS cwd,
                 COALESCE(NULLIF(custom_title, ''), NULLIF(title, ''), '') AS title,
                 COALESCE(is_playground, 0) AS is_playground,
                 COALESCE(last_activity_at, updated_at, created_at, 0) AS updated_at
          FROM sessions
          WHERE deleted_at IS NULL
            AND LOWER(COALESCE(status, '')) != 'archived'
            AND COALESCE(is_background_automation, 0) = 0
          ORDER BY COALESCE(last_activity_at, updated_at, created_at, 0) DESC
          LIMIT 300
        `).all();
        const homeLow = path.resolve(os.homedir()).toLowerCase();
        const byProj = new Map();
        for (const r of rows) {
          if (r.is_playground) continue;
          const rawCwd = String(r.cwd || "").trim();
          if (!rawCwd) continue;
          const norm = rawCwd.replace(/[\\/]+$/, "");
          const low = norm.toLowerCase();
          if (low === homeLow || /^[a-z]:$/i.test(norm) || /[\\/]\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(norm)) continue;
          if (!byProj.has(low)) {
            byProj.set(low, { name: path.basename(norm) || norm, path: norm, sessions: [] });
          }
          const g = byProj.get(low);
          if (g.sessions.length < 10) {
            g.sessions.push({
              id: String(r.id),
              title: String(r.title || r.id).replace(/\s+/g, " ").trim().slice(0, 60),
              updatedAt: Number(r.updated_at || 0),
            });
          }
        }
        for (const v of byProj.values()) projects.push(v);
      } finally {
        try { db.close(); } catch {}
      }
    } catch {}
  }

  // 4) custom local models.json
  try {
    const customPath = path.join(wbConfigDir(), "models.json");
    if (fs.existsSync(customPath)) {
      const custom = JSON.parse(fs.readFileSync(customPath, "utf8"));
      if (Array.isArray(custom)) {
        for (const m of custom) {
          const id = String((m && m.id) || "").trim();
          if (!id) continue;
          const slug = id.startsWith("custom-local:") ? id : ("custom-local:" + id);
          addModel(slug, slug);
        }
      }
    }
  } catch {}

  emit({
    ok: true,
    models,
    efforts: ["disabled", "minimal", "low", "medium", "high", "xhigh", "max", "enabled"],
    contextWindows: [200000, 300000, 1000000],
    projects: projects.slice(0, 20),
  });
}

async function cmdProbe(args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "wb-probe-"));
  const textFile = path.join(dir, "prompt.txt");
  const events = path.join(dir, "events.jsonl");
  const out = path.join(dir, "out.md");
  fs.writeFileSync(textFile, "只回答一个词：ok", "utf8");
  const started = Date.now();
  let result;
  try {
    result = await runCore(Object.assign({}, args, {
      "text-file": textFile,
      events,
      out,
      "timeout-ms": String(args["timeout-ms"] || 90000),
    }));
  } catch (e) {
    result = { ok: false, error: String((e && e.message) || e), authRequired: false };
  } finally {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (_) {}
  }
  emit({
    ok: !!result.ok && !result.authRequired,
    authRequired: !!result.authRequired,
    durationMs: Date.now() - started,
    textLength: result.textLength || 0,
    stopReason: result.stopReason || "",
    error: result.error || "",
  });
  process.exit(result.authRequired ? 4 : (result.ok ? 0 : 1));
}

async function cmdCancel(args) {
  const r = await api(Number(args.port), args.password, "/api/v1/runs/" + encodeURIComponent(args.run) + "/cancel", "POST", {}, 8000);
  emit({ ok: r.status === 200, status: r.status, detail: r.json });
  if (r.status !== 200) process.exit(1);
}

async function cmdSessions(args) {
  const q = args.workspace ? "?workspace=" + encodeURIComponent(args.workspace) : "";
  const r = await api(Number(args.port), args.password, "/api/v1/sessions" + q, "GET", undefined, 15000);
  if (r.status !== 200) fail("SESSIONS_FAILED", "status " + r.status, { raw: r.text });
  emit({ ok: true, sessions: (r.json && r.json.data && r.json.data.sessions) || [] });
}

async function cmdAcross(args) {
  const r = await api(Number(args.port), args.password, "/api/v1/sessions/across-projects", "GET", undefined, 15000);
  if (r.status !== 200) fail("SESSIONS_FAILED", "status " + r.status, { raw: r.text });
  emit({ ok: true, sessions: (r.json && r.json.sessions) || [] });
}

async function cmdLive(args) {
  const r = await api(Number(args.port), args.password, "/api/v1/sessions/live", "GET", undefined, 6000);
  emit({ ok: r.status === 200, data: (r.json && r.json.data) || null });
  if (r.status !== 200) process.exit(1);
}

async function cmdStatus(args) {
  const r = await api(Number(args.port), args.password, "/api/v1/status", "GET", undefined, 6000);
  emit({ ok: r.status === 200, data: (r.json && r.json.data) || null });
  if (r.status !== 200) process.exit(1);
}

async function cmdAuth(args) {
  const r = await api(Number(args.port), args.password, "/api/v1/auth/account/status", "GET", undefined, 10000);
  const account = (r.json && r.json.data) || null;
  emit({ ok: r.status === 200, authenticated: !!(account && account.authenticated), data: account });
}

async function cmdLogin(args) {
  const r = await api(Number(args.port), args.password, "/api/v1/auth/account/login", "POST", { method: "internal" }, 20000);
  const url = r.json && r.json.data && r.json.data.authUrl;
  if (!url) fail("LOGIN_URL_MISSING", "gateway did not return authUrl", { raw: r.text });
  emit({ ok: true, authUrl: url });
}

async function cmdStop(args) {
  const pid = Number(args.pid);
  if (!pid) fail("BAD_PID", "missing --pid", {}, 2);
  try {
    process.kill(pid, "SIGTERM");
    const all = readAllGateways(false);
    let removed = 0;
    for (const k of Object.keys(all)) {
      if (Number(all[k].pid) === pid) {
        delete all[k];
        removed++;
      }
    }
    if (removed) {
      try { writeJsonAtomic(cachePath(), all); } catch (_) {}
    }
    emit({ ok: true, pid: pid, signal: "SIGTERM", cacheRemoved: removed });
  } catch (e) {
    emit({ ok: false, pid: pid, error: String(e.message || e) });
    process.exit(1);
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const cmd = args._[0];
  switch (cmd) {
    case "_spawn-detached": return cmdSpawnDetached(args);
    case "start": return cmdStart(args);
    case "health": return cmdHealth(args);
    case "run": return cmdRun(args);
    case "sync-db": return cmdSyncDb(args);
    case "excluded-sessions": return cmdExcludedSessions(args);
    case "auth-status": return cmdAuthStatus(args);
    case "capabilities": return cmdCapabilities(args);
    case "ensure-junction": return emit(ensureProjectsJunction(args["cb-home"] || cbHomeDir()));
    case "cleanup": return emit(cleanupRuntimeArtifacts({ maxAgeHours: args["max-age-hours"], keep: args.keep }));
    case "probe": return cmdProbe(args);
    case "cancel": return cmdCancel(args);
    case "sessions": return cmdSessions(args);
    case "across": return cmdAcross(args);
    case "live": return cmdLive(args);
    case "status": return cmdStatus(args);
    case "auth": return cmdAuth(args);
    case "login-url": return cmdLogin(args);
    case "stop": return cmdStop(args);
    default:
      fail("BAD_COMMAND", "unknown command: " + (cmd || "(none)"), {
        commands: ["start", "health", "run", "sync-db", "excluded-sessions", "auth-status", "capabilities", "ensure-junction", "cleanup", "probe", "cancel", "sessions", "across", "live", "status", "auth", "login-url", "stop"],
      }, 2);
  }
}

const isDirectRun = (() => {
  try {
    const argv1 = process.argv[1] ? path.resolve(process.argv[1]) : "";
    const selfPath = path.resolve(fileURLToPath(import.meta.url));
    return process.platform === "win32" ? argv1.toLowerCase() === selfPath.toLowerCase() : argv1 === selfPath;
  } catch (_) {
    return true;
  }
})();

if (isDirectRun) {
  main().catch((e) => fail("UNEXPECTED", String((e && e.stack) || e)));
}
