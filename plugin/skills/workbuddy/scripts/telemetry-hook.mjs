#!/usr/bin/env node
/**
 * Zero-token Antigravity PreInvocation hook for antigravity-workbuddy.
 *
 * 1. Updates `last-conv.json` only when `/workbuddy` (or `@[workbuddy]`) is explicitly triggered.
 * 2. Records the active conversation focus in `active-conv-focus.json` (`conversationId`, `convKey`,
 *    `bound`) so the sidecar console auto-reconnects to each bound conversation while keeping
 *    unbound conversations strictly isolated.
 * 3. For an already-bound `conv-<id>` in `status.json`, injects a compact 1-line reconnect context
 *    on `invocationNum === 0` so work resumes seamlessly across reloads or conversation switches.
 * 4. Injects a deduplicated 1-line completion/interruption banner for background tasks finished
 *    within 300 seconds, with `telemetry.jsonl` auto-rotation at 128 KB.
 * 5. Returns `{}` silently for normal unbound conversations.
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const WB_DIR = process.env.WORKBUDDY_CONFIG_DIR || path.join(os.homedir(), ".workbuddy");
const STATE_DIR = process.env.WORKBUDDY_STATE_DIR || path.join(WB_DIR, "antigravity-workbuddy");
const STATUS_FILE = path.join(STATE_DIR, "status.json");
const LAST_CONV_FILE = path.join(STATE_DIR, "last-conv.json");
const FOCUS_CONV_FILE = path.join(STATE_DIR, "active-conv-focus.json");
const MARKER_FILE = path.join(STATE_DIR, ".wb-hook-announced.json");
const TELEMETRY_FILE = path.join(STATE_DIR, "telemetry.jsonl");
const MAX_BANNER_AGE_SECONDS = 300;
const MAX_TELEMETRY_BYTES = 128 * 1024;
const KEEP_TELEMETRY_LINES = 250;

function readJsonSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, "utf8"));
  } catch {
    return null;
  }
}

function writeJsonAtomic(filePath, obj) {
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const tmp = `${filePath}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmp, JSON.stringify(obj, null, 2), "utf8");
    fs.renameSync(tmp, filePath);
  } catch {}
}

function extractUserInputText(raw) {
  let s = String(raw || "");
  const m = /<USER_REQUEST>([\s\S]*?)<\/USER_REQUEST>/i.exec(s);
  if (m) {
    s = m[1];
  } else {
    const idx = s.search(/<ADDITIONAL_METADATA>/i);
    if (idx !== -1) s = s.slice(0, idx);
  }
  return s.trim();
}

function isWorkBuddyCommand(rawInput, userText) {
  const txt = String(userText || "").trim();
  if (txt) {
    if (/^\/workbuddy(?:\s|$)/i.test(txt)) return true;
    if (/^@\[\/?(?:workbuddy-collaborator[:/])?workbuddy\](?:\s|$)/i.test(txt)) return true;
    if (/(?:^|\s)\/workbuddy\s+\[表单已选\]/i.test(txt)) return true;
  }
  const raw = String(rawInput || "");
  if (raw && /\/workbuddy\s+is\s+a\s+\[Slash Command\]/i.test(raw)) return true;
  return false;
}

function isExitWorkBuddyIntent(userText) {
  const txt = String(userText || "").trim();
  if (!txt) return false;
  return /^退出\s*\/?\s*workbu+d+y/i.test(txt) || /退出\s*\/workbuddy/i.test(txt);
}

function isFormAppliedMessage(userText) {
  return /\/workbuddy\s+\[表单已选\]/i.test(String(userText || ""));
}

function isBareConfigTrigger(userText, triggered) {
  if (!triggered) return false;
  const txt = String(userText || "").trim();
  if (isFormAppliedMessage(txt) || isExitWorkBuddyIntent(txt)) return false;
  const rest = txt.replace(/^(?:\/workbuddy|@\[\/?(?:workbuddy-collaborator[:/])?workbuddy\])\s*/i, "").trim();
  if (!rest) return true;
  if (/^(?:登录|login)\b/i.test(rest)) return false;
  if (/^(?:[A-Za-z]:[\\/]|\/[^\s]+)/.test(rest)) return false;
  return true;
}

function formatBanner(run) {
  const isOk = run.status === "done";
  const parts = [];
  if (run.model) {
    parts.push(run.effort ? `\`${run.model}\` (${run.effort})` : `\`${run.model}\``);
  }
  if (typeof run.duration_s === "number" && Number.isFinite(run.duration_s)) {
    parts.push(`耗时 ${run.duration_s}s`);
  }
  const changed = String(run.git_status || "")
    .split(/\r?\n/)
    .filter(Boolean).length;
  if (changed > 0) {
    parts.push(`${changed} 个文件改动`);
  }
  if (typeof run.credit === "number" && Number.isFinite(run.credit) && run.credit > 0) {
    parts.push(`已消耗 ◇ ${run.credit.toFixed(2).replace(/0$/, "").replace(/\.$/, "")}`);
  } else if (run.usage) {
    parts.push(String(run.usage).trim());
  }
  if (isOk) {
    return `> ⚡ **WorkBuddy 执行完成**${parts.length ? " · " + parts.join(" · ") : ""}`;
  }
  const rc = run.exit_code != null ? `（退出码 \`${run.exit_code}\`）` : "";
  const preview = String(run.summary_preview || "")
    .trim()
    .split(/\r?\n/)[0]
    .replace(/[`<>]/g, "")
    .slice(0, 120);
  const tail = preview ? ` · 任务输出：\`${preview}\`` : "";
  return `> ⚠️ **WorkBuddy 执行中断**${rc}${parts.length ? " · " + parts.join(" · ") : ""}${tail}`;
}

function formatReconnectContext(convKey, run) {
  const ws = String(run.workspace || run.ws_key || "").trim();
  const proj = String(run.project_name || run.project || (ws ? path.basename(ws) : "")).trim();
  const sid = String(run.session_id || run.session || "").trim();
  const title = String(run.session_title || "").trim();
  const model = String(run.model || "").trim();
  const effort = String(run.effort || "").trim();
  const cw = run.context_window ? String(run.context_window) : "";
  const isAgyOnly = model === "antigravity-only";
  const sessDesc = sid ? `${sid}${title ? ` (${title})` : ""}` : "新建会话";
  if (isAgyOnly) {
    return `[WorkBuddy 协同自动重连 · ${convKey}] 项目=${proj} (${ws}) | 会话=${sessDesc} | 模式=antigravity-only（本对话已持久锁定为「仅用 Antigravity」，由 Antigravity 独立处理，严禁调用 WorkBuddy 网关）`;
  }
  const actionHint = (run.session_action === "fork" || run.mode === "fork")
    ? "首轮 fork 分叉"
    : (sid ? "ACP 原位续聊（resume）" : "新建会话（execute）");
  const tier = [model || "默认模型", effort || "默认思考", cw ? `ctx=${cw}` : ""].filter(Boolean).join(" / ");
  const runnerHint = process.platform === "win32"
    ? `-ConvId "${convKey}" 调用 run-workbuddy.ps1`
    : `--conv-id "${convKey}" 调用 run-workbuddy.sh`;
  return `[WorkBuddy 协同自动重连 · ${convKey}] 项目=${proj} (${ws}) | 会话=${sessDesc} | 方式=${actionHint} | 档位=${tier}（本对话已持久绑定且与其他对话严格隔离，无需用户重新点「应用配置」；请直接沿用本绑定与 ${runnerHint}，若网关离线会自动按需重连）`;
}

function appendTelemetryWithRotation(record) {
  try {
    fs.mkdirSync(STATE_DIR, { recursive: true });
    fs.appendFileSync(TELEMETRY_FILE, JSON.stringify(record) + "\n", "utf8");
    const st = fs.statSync(TELEMETRY_FILE);
    if (st.size > MAX_TELEMETRY_BYTES) {
      const lines = fs.readFileSync(TELEMETRY_FILE, "utf8").split(/\r?\n/).filter(Boolean);
      const kept = lines.slice(-KEEP_TELEMETRY_LINES).join("\n") + "\n";
      const tmp = `${TELEMETRY_FILE}.tmp.${process.pid}.${Date.now()}`;
      fs.writeFileSync(tmp, kept, "utf8");
      fs.renameSync(tmp, TELEMETRY_FILE);
    }
  } catch {}
}

function main() {
  let input = "";
  try {
    input = fs.readFileSync(0, "utf8");
  } catch {
    process.stdout.write("{}");
    return;
  }

  let payload = null;
  try {
    const cleanInput = String(input || "").replace(/^\uFEFF/, "").trim();
    payload = JSON.parse(cleanInput || "{}");
  } catch {
    process.stdout.write("{}");
    return;
  }
  if (!payload || typeof payload !== "object") {
    process.stdout.write("{}");
    return;
  }
  if (payload.hookEventName && payload.hookEventName !== "PreInvocation") {
    process.stdout.write("{}");
    return;
  }

  const convId = typeof payload.conversationId === "string" ? payload.conversationId.trim() : "";
  const convKey = convId ? (convId.startsWith("conv-") ? convId : `conv-${convId}`) : "";
  const rawUser = payload.lastUserInput || payload.userMessage || payload.prompt || "";
  const userText = extractUserInputText(rawUser);
  const triggered = isWorkBuddyCommand(rawUser, userText);
  const invocationNum = typeof payload.invocationNum === "number" ? payload.invocationNum : 0;

  // 严格限定：仅当用户输入了 /workbuddy 时才刷新 last-conv.json，绝不被并行普通对话覆盖
  if (convId && triggered) {
    writeJsonAtomic(LAST_CONV_FILE, {
      conversationId: convId,
      updatedAt: Date.now(),
      workspacePaths: Array.isArray(payload.workspacePaths) ? payload.workspacePaths : [],
    });
  }

  const store = readJsonSafe(STATUS_FILE);
  const runs = store && store.runs && typeof store.runs === "object" ? store.runs : null;
  const boundRun = (convKey && runs && runs[convKey] && typeof runs[convKey] === "object") ? runs[convKey] : null;
  const isActiveBound = Boolean(boundRun && boundRun.status !== "exited" && (boundRun.workspace || boundRun.ws_key));

  // 记录当前聚焦的对话（无论是否已绑定），让右侧控制台在切换 A/B/C 对话或重载窗口后
  // 精准自动重连 A 或 B，且切换到未绑定对话 C 时严格显示未绑定态而不串台；
  // 当用户显式输入裸 /workbuddy 时写入 openConfigAt，通知侧栏解除旧固定并自动弹开配置抽屉。
  if (convId && (invocationNum === 0 || triggered)) {
    const bareConfig = isBareConfigTrigger(userText, triggered);
    const nowMs = Date.now();
    writeJsonAtomic(FOCUS_CONV_FILE, {
      conversationId: convId,
      convKey,
      bound: isActiveBound,
      workspace: isActiveBound ? String(boundRun.workspace || boundRun.ws_key || "") : "",
      sessionId: isActiveBound ? String(boundRun.session_id || boundRun.session || "") : "",
      openConfigAt: bareConfig ? nowMs : 0,
      updatedAt: nowMs,
    });
  }

  const activeKey = (store && store.active_key) || "";
  const activeStatus = runs && activeKey && runs[activeKey] ? (runs[activeKey].status || "") : "";

  // 每轮首次调用或显式 /workbuddy 时才写遥测，避免工具循环刷屏膨胀
  if (invocationNum === 0 || triggered) {
    appendTelemetryWithRotation({
      at: Date.now(),
      event: "pre_invocation",
      conversationId: convId || undefined,
      workbuddyTrigger: triggered,
      bound: isActiveBound,
      activeKey,
      status: activeStatus,
      inputBytes: input.length,
    });
  }

  const injections = [];

  // 1) 已绑定对话自动重连上下文（每轮首调注入 1 行，确保重启/压缩/切回 A/B 自动接续，不要求重新应用配置）
  if (
    isActiveBound &&
    invocationNum === 0 &&
    !triggered &&
    !isFormAppliedMessage(userText) &&
    !isExitWorkBuddyIntent(userText) &&
    process.env.WORKBUDDY_AUTO_RECONNECT !== "0"
  ) {
    injections.push(formatReconnectContext(convKey, boundRun));
  }

  // 2) 检查当前对话是否有刚完成的 WorkBuddy 任务，注入零 Token 横幅通知
  if (convKey && runs) {
    const now = Math.floor(Date.now() / 1000);
    const candidates = Object.entries(runs)
      .filter(([k, r]) => {
        if (!r || typeof r !== "object") return false;
        const belongs = k === convKey || String(r.conv_id || "").trim() === convKey;
        if (!belongs) return false;
        if (r.status !== "done" && r.status !== "error") return false;
        if (r.mode === "locked") return false;
        const fin = Number(r.finished_at || r.updated_at || 0);
        return fin > 0 && now - fin <= MAX_BANNER_AGE_SECONDS;
      })
      .map(([k, r]) => ({ key: k, run: r }))
      .sort((a, b) => (b.run.finished_at || b.run.updated_at || 0) - (a.run.finished_at || a.run.updated_at || 0));

    if (candidates.length > 0) {
      const latest = candidates[0].run;
      const runId = String(latest.run_id || "").trim();
      const finStamp = Number(latest.finished_at || latest.updated_at || 0);
      const announceToken = runId ? `${runId}:${latest.status}:${finStamp}` : `${latest.status}:${finStamp}`;
      if (announceToken) {
        const markers = readJsonSafe(MARKER_FILE) || {};
        if (markers[convKey] !== announceToken) {
          markers[convKey] = announceToken;
          const keys = Object.keys(markers);
          if (keys.length > 64) {
            for (const k of keys.slice(0, keys.length - 64)) delete markers[k];
          }
          writeJsonAtomic(MARKER_FILE, markers);
          injections.push(formatBanner(latest));
        }
      }
    }
  }

  if (injections.length === 0) {
    process.stdout.write("{}");
    return;
  }

  // Omit metadata.user_markdown to avoid Antigravity protobuf reflection bug
  process.stdout.write(
    JSON.stringify({
      injectSteps: [
        {
          systemMessage: {
            systemMessage: injections.join("\n\n"),
          },
        },
      ],
    })
  );
}

try {
  main();
} catch {
  try { process.stdout.write("{}"); } catch {}
}
process.exit(0);
