#!/usr/bin/env node
/**
 * console-smoke.mjs — antigravity-workbuddy 前后端、网关与钩子自动化回归测试（无浏览器依赖）
 *
 * 覆盖验证：
 *   1) index.html 静态 DOM ID 完整性 + 最小 DOM 桩运行（Markdown/表格/代码块复制/MathML/路径芯片/思考与工具卡片/抽屉不被轮询关闭）
 *   2) server.mjs 多对话严格隔离（conv-a/conv-b 隔离、无 conv 不受过期 last-conv.json 劫持、run-* 归并、/api/send-chat TTL 校验）
 *   3) 真实认证状态判定（严禁将 local_storage/*.info 误判为已登录；校验 cbhome/auth/workbuddy-gateway.info 与 .logout 标记；/api/login 面板一键登录）
 *   4) WorkBuddy 5.13.x JSONL 完整解析（reasoning、function_call+function_call_result 配对、忽略 [object Object]、附件、按 conversationRequestId 聚合多步积分）
 *   5) workbuddy.db 会话配置预填、删除/归档过滤、重命名与热切回写、历史上下文附带实时 Git 快照
 *   6) wb-gateway.mjs 单元测试（ACP 图片内容块、projects Junction 自愈、cleanup 清理、5.13+ CODEBUDDY_AUTH_FILE_PATH 探测、桌面端插话增量对比）
 *   7) telemetry-hook.mjs 单元测试（/workbuddy 专属更新、零 Token injectSteps 横幅注入与去重、telemetry.jsonl 超 128KB 自动轮转）
 *
 * 用法: node tests/console-smoke.mjs [index.html 路径]
 */

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { spawn, execFileSync } from "node:child_process";
import { pathToFileURL } from "node:url";

const htmlPath = process.argv[2] || path.join(process.cwd(), "plugin", "sidecars", "workbuddy-console", "index.html");
const serverPath = path.join(path.dirname(htmlPath), "server.mjs");
const html = fs.readFileSync(htmlPath, "utf8");

let failures = 0;
function check(name, cond, detail) {
  if (cond) {
    console.log("  PASS  " + name);
  } else {
    failures++;
    console.log("  FAIL  " + name + (detail ? "  -> " + detail : ""));
  }
}

// ---- 1) 静态：脚本引用的 getElementById 都存在于 HTML ----
const idsInHtml = new Set([...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]));
const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
const js = scriptMatch ? scriptMatch[1] : "";
const queriedIds = [...new Set([...js.matchAll(/document\.getElementById\("([^"]+)"\)/g)].map((m) => m[1]))];
const missingIds = queriedIds.filter((id) => !idsInHtml.has(id));
check("脚本引用的 getElementById 都存在于 HTML", missingIds.length === 0, "缺失: " + missingIds.join(", "));

// ---- 2) 动态：最小 DOM 桩执行脚本 + 富渲染 + 抽屉防抢占关闭 ----
function makeEl(id) {
  const el = {
    id,
    innerHTML: "",
    textContent: "",
    value: "",
    href: "",
    disabled: false,
    open: false,
    className: "",
    dataset: {},
    style: {},
    listeners: {},
    scrollTop: 0,
    scrollHeight: 100,
    clientHeight: 100,
    classList: {
      _set: new Set(),
      add(c) { this._set.add(c); },
      remove(c) { this._set.delete(c); },
      toggle(c, force) { if (force === undefined) { if (this._set.has(c)) this._set.delete(c); else this._set.add(c); } else if (force) this._set.add(c); else this._set.delete(c); },
      contains(c) { return this._set.has(c); },
    },
    addEventListener(type, fn) {
      if (!this.listeners[type]) this.listeners[type] = [];
      this.listeners[type].push(fn);
    },
    querySelector() {
      return makeEl(id + "-child");
    },
    querySelectorAll() {
      return [];
    },
    getAttribute(k) {
      return this.dataset[k] || "";
    },
    setAttribute(k, v) {
      this.dataset[k] = v;
    },
    focus() {},
    select() {},
  };
  return el;
}

const elements = new Map();
const docListeners = {};
const document = {
  getElementById(id) {
    if (!elements.has(id)) elements.set(id, makeEl(id));
    return elements.get(id);
  },
  addEventListener(type, fn) {
    if (!docListeners[type]) docListeners[type] = [];
    docListeners[type].push(fn);
  },
  createElement(tag) { return makeEl(tag); },
  body: { appendChild() {}, removeChild() {} },
  execCommand() { return true; },
};

const optionsPayload = {
  ok: true,
  models: [{ slug: "deepseek-v4.1-flash", name: "deepseek-v4.1-flash" }, { slug: "glm-5.4", name: "glm-5.4" }],
  efforts: ["disabled", "minimal", "low", "medium", "high", "xhigh", "max", "enabled"],
  contextWindows: [200000, 300000, 1000000],
  projects: [{
    name: "demo",
    path: "C:\\repo\\demo",
    sessions: [{
      id: "aaa",
      title: "演示会话",
      cwd: "C:\\repo\\demo",
      time: "12-15 10:00",
      messages: 3,
      model: "glm-5.4",
      effort: "enabled",
      contextWindow: 300000,
    }],
  }],
  unassigned: [],
};

const activeStatusPayload = {
  ok: true,
  selectedKey: "conv-1",
  matchScope: "conv",
  state: {
    status: "done",
    workspace: "C:\\repo\\demo",
    project_name: "demo",
    session_id: "aaa",
    session_title: "演示会话",
    model: "deepseek-v4.1-flash",
    effort: "high",
    context_window: 1000000,
    updated_at: 100,
  },
  auth: { loggedIn: true, canPersist: true, authFileValid: true, text: "ok" },
  gateways: [],
  transcript: {
    sessionId: "aaa",
    source: "jsonl",
    totalCount: 5,
    dialogueCount: 2,
    truncated: false,
    items: [
      { kind: "user", text: "检查 C:\\repo\\demo\\src\\app.ts 并执行测试", attachments: [{ label: "shot.png", path: "C:\\repo\\demo\\shot.png", icon: "🖼" }], ts: 1766200000000 },
      { kind: "reasoning", text: "先读取 src/app.ts 确认导出签名。", ts: 1766200001000 },
      { kind: "command", name: "Bash", cmd: "npm test", status: "completed", output: "4 passed", ts: 1766200002000 },
      { kind: "reasoning", text: "测试通过后再写入补丁。", ts: 1766200002500 },
      { kind: "file", name: "Write", op: "write", filePath: "C:\\repo\\demo\\src\\app.ts", summary: "C:\\repo\\demo\\src\\app.ts", status: "completed", output: "ok", ts: 1766200003000 },
      {
        kind: "assistant",
        text: "## 结果汇总\n\n| 指标 | 值 |\n| --- | --- |\n| 通过 | 4/4 |\n\n```js\nconsole.log('ok');\n```\n\n公式：$a^2 + b^2 = c^2$，已更新 `C:\\repo\\demo\\src\\app.ts`。",
        credit: 0.25,
        model: "DeepSeek-V4.1-Flash",
        ts: 1766200004000,
      },
    ],
  },
};

const fetchCalls = [];
const intervalCallbacks = [];
function fakeFetch(url) {
  fetchCalls.push(String(url));
  const u = String(url);
  const body = u.includes("/api/options")
    ? optionsPayload
    : u.includes("/api/status")
      ? activeStatusPayload
      : u.includes("/api/quota")
        ? { ok: true, context: { used: 30000, size: 1000000, pct: 3 }, credits: { today: 1.5, session: 0.25 }, tokens: { cacheHitPct: 80 } }
        : { ok: true };
  return Promise.resolve({ ok: true, json: () => Promise.resolve(body) });
}

const sandbox = {
  document,
  window: { sidecar: { fetch: fakeFetch, conversationId: "1" }, open: () => {} },
  navigator: { clipboard: { writeText: () => Promise.resolve() } },
  fetch: fakeFetch,
  setInterval(fn) { intervalCallbacks.push(fn); return intervalCallbacks.length; },
  setTimeout: () => 0,
  clearTimeout: () => {},
  clearInterval: () => {},
  console,
  Promise,
  Date,
  Math,
  URL,
  encodeURIComponent,
  decodeURIComponent,
  parseInt,
  parseFloat,
  Number,
  isFinite,
  isNaN,
  Array,
  Object,
  String,
  Boolean,
  JSON,
  Error,
  RegExp,
  Set,
  Map,
};
sandbox.window.document = document;

let runtimeError = null;
try {
  vm.createContext(sandbox);
  vm.runInContext(js, sandbox, { timeout: 5000 });
} catch (e) {
  runtimeError = e;
}
check("前端脚本执行无异常", runtimeError === null, runtimeError ? String(runtimeError && runtimeError.stack).split("\n")[0] : "");

await new Promise((r) => setTimeout(r, 60));
check("初始请求携带 conv=conv-1", fetchCalls.some((u) => u.includes("/api/status") && u.includes("conv=conv-1")), fetchCalls.join(","));

const feedEl = elements.get("feed");
const feedHtml = (feedEl && feedEl.innerHTML) || "";
const opsGroupMatches = feedHtml.match(/<details class="ops-group">/g) || [];
check(
  "控制台富渲染合并多段思考+命令+文件为 1 条执行过程卡片，并正确输出表格/代码块复制/LaTeX/路径芯片",
  opsGroupMatches.length === 1 &&
    feedHtml.includes("执行过程") &&
    feedHtml.includes("思考 2") &&
    feedHtml.includes("命令 1") &&
    feedHtml.includes("文件改动 1") &&
    feedHtml.includes("md-table") &&
    feedHtml.includes("data-copy-code") &&
    feedHtml.includes("<math") &&
    feedHtml.includes("path-chip") &&
    feedHtml.includes("att-chip"),
  "opsGroups=" + opsGroupMatches.length + " " + feedHtml.slice(0, 400)
);

// 模拟用户点击「切换配置」打开抽屉，再触发一次 poll()，确认抽屉不会被关掉
const switchBtn = elements.get("switchBtn");
const cfgDrawer = elements.get("cfgDrawer");
if (switchBtn && switchBtn.listeners.click && switchBtn.listeners.click[0]) {
  switchBtn.listeners.click[0]({ currentTarget: switchBtn });
  await new Promise((r) => setTimeout(r, 40));
}
check("点击切换配置后抽屉打开", cfgDrawer && cfgDrawer.style.display === "flex", cfgDrawer && cfgDrawer.style.display);

for (const cb of intervalCallbacks) {
  try { cb(); } catch {}
}
await new Promise((r) => setTimeout(r, 50));
check("轮询 poll() 不会强制关闭已打开的配置抽屉", cfgDrawer && cfgDrawer.style.display === "flex", cfgDrawer && cfgDrawer.style.display);

// ---- 3) 真实 server.mjs 接口、认证真实性、多对话隔离与 5.13.x JSONL 解析测试 ----
if (fs.existsSync(serverPath)) {
  const tmpState = fs.mkdtempSync(path.join(os.tmpdir(), "wb-console-smoke-"));
  const port = 18890 + Math.floor(Math.random() * 80);

  // 构造假的 local_storage/*.info 验证不会被误报为已登录
  const fakeLocalStorage = path.join(tmpState, "cbhome", "local_storage");
  fs.mkdirSync(fakeLocalStorage, { recursive: true });
  fs.writeFileSync(path.join(fakeLocalStorage, "entry.info"), '{"notAuth":true}', "utf8");

  const child = spawn(process.execPath, [serverPath], {
    env: Object.assign({}, process.env, {
      WORKBUDDY_CONSOLE_STANDALONE: "1",
      PORT: String(port),
      WORKBUDDY_STATE_DIR: tmpState,
      WORKBUDDY_LOGIN_DRY_RUN: "1",
    }),
    stdio: ["ignore", "pipe", "pipe"],
  });
  let ready = false;
  for (let i = 0; i < 25; i++) {
    await new Promise((r) => setTimeout(r, 150));
    try {
      const h = await fetch(`http://127.0.0.1:${port}/healthz`);
      if (h.ok) { ready = true; break; }
    } catch {}
  }
  check("server.mjs standalone 可启动", ready);
  if (ready) {
    try {
      const optRes = await (await fetch(`http://127.0.0.1:${port}/api/options`)).json();
      check(
        "/api/options 返回模型、efforts(含 disabled/minimal/enabled) 与 contextWindows",
        Array.isArray(optRes.models) &&
          optRes.models.length > 0 &&
          Array.isArray(optRes.efforts) &&
          optRes.efforts.includes("disabled") &&
          optRes.efforts.includes("minimal") &&
          optRes.efforts.includes("enabled") &&
          Array.isArray(optRes.contextWindows) &&
          optRes.contextWindows.includes(300000)
      );

      // 仅有 local_storage/*.info 时必须返回 loggedIn: false
      const stUnauth = await (await fetch(`http://127.0.0.1:${port}/api/status?conv=conv-a`)).json();
      check("认证校验不再误判 local_storage/*.info 为已登录", stUnauth.auth && stUnauth.auth.loggedIn === false, JSON.stringify(stUnauth.auth));

      // 写入真实隔离 auth 文件后应返回 loggedIn: true；加 .logout 标记后立即返回 false
      const authFile = path.join(tmpState, "cbhome", "auth", "workbuddy-gateway.info");
      fs.mkdirSync(path.dirname(authFile), { recursive: true });
      fs.writeFileSync(authFile, JSON.stringify({ accessToken: "tok-smoke-1234567890", account: { userName: "tester" } }), "utf8");
      const stAuthed = await (await fetch(`http://127.0.0.1:${port}/api/status?conv=conv-a`)).json();
      check("真实隔离凭证 workbuddy-gateway.info 正确识别为已登录", stAuthed.auth && stAuthed.auth.loggedIn === true && stAuthed.auth.account === "tester", JSON.stringify(stAuthed.auth));

      fs.writeFileSync(authFile + ".logout", "1", "utf8");
      const stLogout = await (await fetch(`http://127.0.0.1:${port}/api/status?conv=conv-a`)).json();
      check("存在 .logout 标记时正确识别为未登录", stLogout.auth && stLogout.auth.loggedIn === false, JSON.stringify(stLogout.auth));
      fs.unlinkSync(authFile + ".logout");

      // 面板内一键登录 API
      const loginRes = await (await fetch(`http://127.0.0.1:${port}/api/login`, { method: "POST" })).json();
      check("POST /api/login 支持面板内直出 OAuth 登录链接", loginRes.ok === true && typeof loginRes.authUrl === "string" && loginRes.authUrl.startsWith("https://"), JSON.stringify(loginRes));

      // A/B 多对话持久隔离 + 焦点自动重连 + 退 A 不影响 B
      const bindRes = await (await fetch(`http://127.0.0.1:${port}/api/bind?conv=conv-a&workspace=${encodeURIComponent(process.cwd())}&project=wbA&session_id=sid-a&session_title=${encodeURIComponent("会话A")}&model=deepseek-v4.1-flash&effort=high&context_window=300000`, { method: "POST" })).json();
      check("/api/bind 绑定 conv-a（含 context_window）成功", bindRes.ok === true && bindRes.key === "conv-a" && bindRes.entry && bindRes.entry.context_window === 300000, JSON.stringify(bindRes));

      const bindResB = await (await fetch(`http://127.0.0.1:${port}/api/bind?conv=conv-b&workspace=${encodeURIComponent(os.tmpdir())}&project=wbB&session_id=sid-b&session_title=${encodeURIComponent("会话B")}&model=glm-5.4&effort=low`, { method: "POST" })).json();
      check("/api/bind 并行绑定 conv-b 成功", bindResB.ok === true && bindResB.key === "conv-b", JSON.stringify(bindResB));

      const stA = await (await fetch(`http://127.0.0.1:${port}/api/status?conv=conv-a`)).json();
      const stB = await (await fetch(`http://127.0.0.1:${port}/api/status?conv=conv-b`)).json();
      const stC = await (await fetch(`http://127.0.0.1:${port}/api/status?conv=conv-c`)).json();
      check("conv-a 与 conv-b 各自读取独立绑定且返回双对话清单", Boolean(stA.state && stA.state.session_id === "sid-a" && stB.state && stB.state.session_id === "sid-b" && Array.isArray(stA.boundConversations) && stA.boundConversations.length === 2));
      check("未绑定 conv-c 不会串台读取 conv-a/conv-b 状态", stC.state === null && stC.matchScope === "unmatched", JSON.stringify(stC.state));

      // 切回聚焦 conv-a -> 无 conv 参数时自动重连 conv-a；聚焦 conv-b -> 自动切到 conv-b；聚焦未绑定 conv-c -> 严格隔离 unmatched
      fs.writeFileSync(path.join(tmpState, "active-conv-focus.json"), JSON.stringify({ conversationId: "a", convKey: "conv-a", bound: true, updatedAt: Date.now() }), "utf8");
      const stAutoA = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
      fs.writeFileSync(path.join(tmpState, "active-conv-focus.json"), JSON.stringify({ conversationId: "b", convKey: "conv-b", bound: true, updatedAt: Date.now() }), "utf8");
      const stAutoB = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
      fs.writeFileSync(path.join(tmpState, "active-conv-focus.json"), JSON.stringify({ conversationId: "c", convKey: "conv-c", bound: false, updatedAt: Date.now() }), "utf8");
      const stAutoC = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
      check(
        "侧栏无 conv 参数时按焦点自动重连 conv-a / conv-b，且切到未绑定 conv-c 时严格隔离",
        stAutoA.selectedKey === "conv-a" && stAutoA.matchScope === "focus_conv" &&
          stAutoB.selectedKey === "conv-b" && stAutoB.matchScope === "focus_conv" &&
          stAutoC.state === null && stAutoC.matchScope === "unmatched" && stAutoC.boundConversations.length === 2,
        JSON.stringify({ a: stAutoA.selectedKey, b: stAutoB.selectedKey, c: stAutoC.matchScope })
      );

      // 裸 /workbuddy 触发 openConfigAt 时 /api/status 透出 openConfigRequestedAt，/api/bind 后自动清零
      const reqCfgTs = Date.now();
      fs.writeFileSync(path.join(tmpState, "active-conv-focus.json"), JSON.stringify({ conversationId: "a", convKey: "conv-a", bound: true, openConfigAt: reqCfgTs, updatedAt: reqCfgTs }), "utf8");
      const stReqCfg = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
      await fetch(`http://127.0.0.1:${port}/api/bind?conv=conv-a&workspace=${encodeURIComponent(process.cwd())}&session_id=sid-a&model=deepseek-v4.1-flash&effort=high`, { method: "POST" });
      const stAfterBind = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
      check(
        "裸 /workbuddy 透出 openConfigRequestedAt 供侧栏自动弹配置页，绑定后自动清零",
        stReqCfg.openConfigRequestedAt === reqCfgTs && stAfterBind.openConfigRequestedAt === 0,
        JSON.stringify({ before: stReqCfg.openConfigRequestedAt, after: stAfterBind.openConfigRequestedAt })
      );

      // 删除焦点文件并仅保留过期 last-conv.json 时，仍保持 unscoped 防劫持
      fs.unlinkSync(path.join(tmpState, "active-conv-focus.json"));
      fs.writeFileSync(path.join(tmpState, "last-conv.json"), JSON.stringify({ conversationId: "a", updatedAt: Date.now() - 3600_000 }), "utf8");
      const stUnscoped = await (await fetch(`http://127.0.0.1:${port}/api/status`)).json();
      check("无 conv/workspace/focus 时不会被过期 last-conv.json 劫持状态", stUnscoped.state === null && stUnscoped.matchScope === "unscoped", JSON.stringify({ state: stUnscoped.state, scope: stUnscoped.matchScope }));

      const renRes = await (await fetch(`http://127.0.0.1:${port}/api/rename?conv=conv-a&title=${encodeURIComponent("测试会话标题")}`, { method: "POST" })).json();
      check("/api/rename 成功", renRes.ok === true && renRes.title === "测试会话标题");

      const diffRes = await (await fetch(`http://127.0.0.1:${port}/api/diff?workspace=${encodeURIComponent(process.cwd())}`)).json();
      check("/api/diff 返回结构化响应", diffRes.ok === true && typeof diffRes.isGit === "boolean");

      const exitRes = await (await fetch(`http://127.0.0.1:${port}/api/exit?key=conv-a`, { method: "POST" })).json();
      const stBAfterExitA = await (await fetch(`http://127.0.0.1:${port}/api/status?conv=conv-b`)).json();
      check("/api/exit 仅退出 conv-a，并行 conv-b 绑定完好不受影响", exitRes.ok === true && stBAfterExitA.state && stBAfterExitA.state.status === "ready" && stBAfterExitA.state.session_id === "sid-b");
      await fetch(`http://127.0.0.1:${port}/api/exit?key=conv-b`, { method: "POST" });

      const htmlText = await (await fetch(`http://127.0.0.1:${port}/`)).text();
      check(
        "index.html 含一键登录、实时切换、用量胶囊且无重载桌面端按钮",
        !htmlText.includes('id="reloadDesktopBtn"') &&
          htmlText.includes('id="loginQuickBtn"') &&
          htmlText.includes('id="quotaPill"') &&
          htmlText.includes('id="cfgSessionActionSeg"') &&
          htmlText.includes("/api/update-config") &&
          htmlText.includes("/api/login") &&
          htmlText.includes("inlineModelSelect") &&
          htmlText.includes("inlineEffortSelect") &&
          htmlText.includes("inlineCtxSelect") &&
          htmlText.includes('data-kind="unassigned-new"')
      );

      // ---- 4) WorkBuddy 5.13.x JSONL 全协议解析 + DB 同步/预填 + /api/send-chat TTL ----
      const fakeWb = fs.mkdtempSync(path.join(os.tmpdir(), "wb-jsonl-smoke-"));
      const projDir = path.join(fakeWb, "projects", "demo-slug");
      fs.mkdirSync(projDir, { recursive: true });
      const sid = "11111111-2222-3333-4444-555555555555";
      const sidDeleted = "22222222-2222-3333-4444-555555555555";
      const sidArchived = "33333333-2222-3333-4444-555555555555";
      fs.writeFileSync(path.join(projDir, sid + ".jsonl"), [
        JSON.stringify({
          type: "message",
          role: "user",
          content: [
            { type: "input_text", text: "<system-reminder>noise</system-reminder><user_query>帮我修一个 bug</user_query><image_local_path>C:\\repo\\demo\\bug.png</image_local_path>" },
          ],
        }),
        JSON.stringify({
          type: "reasoning",
          conversationRequestId: "req-1",
          rawContent: [{ type: "thinking", text: "先跑测试定位报错行号。" }],
          providerData: { rawUsage: { credit: 0.03 } },
        }),
        JSON.stringify({
          type: "function_call",
          conversationRequestId: "req-1",
          callId: "call-1",
          name: "Bash",
          arguments: JSON.stringify({ command: "npm test" }),
          providerData: { rawUsage: { credit: 0.05 } },
        }),
        JSON.stringify({
          type: "function_call_result",
          conversationRequestId: "req-1",
          callId: "call-1",
          name: "Bash",
          output: "[object Object]",
          providerData: { toolResult: { title: "npm test", content: "FAIL src/calc.test.js", exitCode: 1 } },
        }),
        JSON.stringify({
          type: "function_call",
          conversationRequestId: "req-1",
          callId: "call-2",
          name: "Edit",
          arguments: JSON.stringify({ file_path: "C:\\repo\\demo\\src\\calc.js" }),
          providerData: { rawUsage: { credit: 0.04 } },
        }),
        JSON.stringify({
          type: "function_call_result",
          conversationRequestId: "req-1",
          callId: "call-2",
          name: "Edit",
          output: "updated calc.js",
        }),
        JSON.stringify({
          type: "message",
          role: "assistant",
          conversationRequestId: "req-1",
          content: [{ type: "output_text", text: "已经定位并修复该 bug。" }],
          providerData: {
            requestModelName: "DeepSeek-V4.1-Flash",
            rawUsage: { credit: 0.12 },
            usage: { requests: 1, inputTokens: 40000, outputTokens: 200, inputTokensDetails: [{ cached_tokens: 30000 }] },
          },
        }),
        JSON.stringify({
          type: "message",
          role: "user",
          content: [{ type: "input_text", text: '<system-reminder data-role="external-desktop-sync">\n[User]: 111\n</system-reminder>\n\nYou are the Principal Software Engineer in a Google Antigravity + WorkBuddy workflow.\n\nSpecification follows:\n---\n确认同步测试' }],
        }),
        JSON.stringify({
          type: "message",
          role: "assistant",
          conversationRequestId: "req-2",
          content: [{ type: "output_text", text: "确认已收到 111。" }],
          providerData: { requestModelName: "DeepSeek-V4.1-Flash", rawUsage: { credit: 0.09 } },
        }),
      ].join("\n"), "utf8");
      fs.writeFileSync(path.join(projDir, sidDeleted + ".jsonl"), JSON.stringify({ type: "message", role: "user", content: [{ type: "input_text", text: "已删除测试会话" }] }) + "\n", "utf8");
      fs.writeFileSync(path.join(projDir, sidArchived + ".jsonl"), JSON.stringify({ type: "message", role: "user", content: [{ type: "input_text", text: "已归档测试会话" }] }) + "\n", "utf8");
      // 模拟另一个今天通过 ACP 跑出的会话：同时包含昨天的 99 积分和今天的 15.03 积分（只应计入 15.03）
      const sidAcpOther = "44444444-5555-6666-7777-888888888888";
      const nowForTest = Date.now();
      const oldTs30d = nowForTest - 30 * 24 * 3600 * 1000;
      const oldTs2d = nowForTest - 2 * 24 * 3600 * 1000;
      const makeUuidV7 = (ms, tail) => ms.toString(16).padStart(12, "0") + "7000" + "9" + tail.padEnd(15, "0").slice(0, 15);
      fs.writeFileSync(path.join(projDir, sidAcpOther + ".jsonl"), [
        JSON.stringify({ type: "message", role: "assistant", timestamp: oldTs2d, providerData: { rawUsage: { credit: 99.0 } } }),
        JSON.stringify({ type: "message", role: "assistant", timestamp: nowForTest, providerData: { rawUsage: { credit: 15.03 } } }),
      ].join("\n") + "\n", "utf8");

      try {
        const { DatabaseSync } = await import("node:sqlite");
        const fakeDb = new DatabaseSync(path.join(fakeWb, "workbuddy.db"));
        fakeDb.exec(`CREATE TABLE sessions (
          id TEXT PRIMARY KEY, cwd TEXT, user_id TEXT, title TEXT, custom_title TEXT,
          status TEXT, created_at INTEGER, updated_at INTEGER, last_activity_at INTEGER,
          deleted_at INTEGER, is_playground INTEGER, is_background_automation INTEGER,
          model TEXT, thought_level TEXT, context_window INTEGER
        )`);
        const nowMs = Date.now();
        fakeDb.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(sid, "C:/repo/demo", "u1", "正常活跃会话", null, "completed", nowMs, nowMs, nowMs, null, 0, 0, "deepseek-v4.1-flash", "enabled", 300000);
        fakeDb.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(sidDeleted, "C:/repo/demo", "u1", "已删除会话", null, "completed", nowMs, nowMs, nowMs, nowMs, 0, 0, null, null, null);
        fakeDb.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run(sidArchived, "C:/repo/demo", "u1", "已归档会话", null, "archived", nowMs, nowMs, nowMs, null, 0, 0, null, null, null);
        fakeDb.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("sid-old-viewed", "C:/repo/demo", "u1", "旧会话被点开", null, "completed", oldTs30d, nowMs, oldTs30d, null, 0, 0, null, null, null);
        fakeDb.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("sid-multi-day", "C:/repo/demo", "u1", "跨天会话", null, "completed", oldTs2d, nowMs, nowMs, null, 0, 0, null, null, null);
        fakeDb.prepare("INSERT INTO sessions VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)").run("sid-mac-tmp", "/var/folders/ab/cd/T/wb-probe", "u1", "mac临时探测", null, "completed", nowMs, nowMs, nowMs, null, 0, 0, null, null, null);
        fakeDb.exec(`CREATE TABLE session_usage (
          session_id TEXT PRIMARY KEY, used INTEGER, size INTEGER, updated_at INTEGER, credit_json TEXT
        )`);
        fakeDb.prepare("INSERT INTO session_usage VALUES (?,?,?,?,?)").run(sid, 40000, 1000000, nowMs, JSON.stringify({ t1: 4.25 }));
        // 旧会话被桌面端点开刷新 updated_at=nowMs，但 credit_json 里的 UUIDv7 是 30 天前的 2391.69 -> 绝不能计入今日
        fakeDb.prepare("INSERT INTO session_usage VALUES (?,?,?,?,?)").run("sid-old-viewed", 1000, 1000000, nowMs, JSON.stringify({ [makeUuidV7(oldTs30d, "1")]: 2391.69 }));
        // 跨天会话含 2 天前的 80.0 与今天的 3.5 -> 只应计入今天的 3.5
        fakeDb.prepare("INSERT INTO session_usage VALUES (?,?,?,?,?)").run("sid-multi-day", 2000, 1000000, nowMs, JSON.stringify({ [makeUuidV7(oldTs2d, "2")]: 80.0, [makeUuidV7(nowMs, "3")]: 3.5 }));
        fakeDb.close();
      } catch {}

      const pgRootTmp = path.join(fakeWb, "WorkBuddyPlaygrounds");
      const port2 = port + 1;
      const child2 = spawn(process.execPath, [serverPath], {
        env: Object.assign({}, process.env, {
          WORKBUDDY_CONSOLE_STANDALONE: "1",
          PORT: String(port2),
          WORKBUDDY_CONFIG_DIR: fakeWb,
          WORKBUDDY_STATE_DIR: tmpState,
          WORKBUDDY_PLAYGROUND_DIR: pgRootTmp,
          WORKBUDDY_SEND_CHAT_DRY_RUN: "1",
        }),
        stdio: ["ignore", "pipe", "pipe"],
      });
      let ready2 = false;
      for (let i = 0; i < 20; i++) {
        await new Promise((r) => setTimeout(r, 150));
        try { if ((await fetch(`http://127.0.0.1:${port2}/healthz`)).ok) { ready2 = true; break; } } catch {}
      }
      if (ready2) {
        const b2 = await (await fetch(`http://127.0.0.1:${port2}/api/bind?workspace=${encodeURIComponent(process.cwd())}&session_id=${sid}&session_action=fork`, { method: "POST" })).json();
        check(
          "桌面端历史提取非空、清洗外部同步标签且含触碰文件清单",
          b2.ok === true &&
            b2.history_turns === 4 &&
            b2.history_context.includes("帮我修一个 bug") &&
            b2.history_context.includes("确认同步测试") &&
            b2.history_context.includes("calc.js") &&
            !b2.history_context.includes("<system-reminder") &&
            !b2.history_context.includes("Principal Software Engineer"),
          JSON.stringify(b2)
        );
        check("/api/bind 支持 session_action=fork", b2.entry && b2.entry.session_action === "fork" && b2.entry.mode === "fork", JSON.stringify(b2.entry));

        const bPg = await (await fetch(`http://127.0.0.1:${port2}/api/bind?conv=conv-pg&playground=1&workspace=__new_playground__&model=deepseek-v4.1-flash&effort=high`, { method: "POST" })).json();
        const pgWs = (bPg && bPg.entry && bPg.entry.workspace) || "";
        check(
          "/api/bind 支持新建独立任务（自动创建时间戳沙盒目录并返回真实路径）",
          bPg.ok === true &&
            Boolean(bPg.binding_id) &&
            bPg.entry.project === "独立任务" &&
            bPg.entry.session_id === "" &&
            /[\\/]\d{4}-\d{2}-\d{2}-\d{2}-\d{2}-\d{2}$/.test(pgWs) &&
            fs.existsSync(pgWs),
          JSON.stringify(bPg)
        );

        const q2 = await (await fetch(`http://127.0.0.1:${port2}/api/quota?session_id=${sid}&refresh=1`)).json();
        // 今日应精确等于 4.25(sid) + 3.5(sid-multi-day今日) + 15.03(sidAcpOther今日) = 22.78，共 3 个活跃会话（严禁计入 30 天前 2391.69 和 2 天前 80+99）
        check(
          "/api/quota 按 UUIDv7 与 JSONL 行级时间戳精确统计今日消耗（排除旧会话历史积分，汇总多会话今日增量）",
          q2.ok === true &&
            q2.context.used === 40000 &&
            q2.context.pct === 4 &&
            q2.credits.session === 4.25 &&
            Math.abs(q2.credits.today - 22.78) < 0.01 &&
            q2.credits.todaySessions === 3 &&
            q2.tokens.cacheHitPct === 75,
          JSON.stringify(q2)
        );

        const st2 = await (await fetch(`http://127.0.0.1:${port2}/api/status?key=${encodeURIComponent(b2.key)}`)).json();
        const items2 = (st2.transcript && st2.transcript.items) || [];
        const user0 = items2.find((it) => it.kind === "user");
        const reasoning0 = items2.find((it) => it.kind === "reasoning");
        const cmd0 = items2.find((it) => it.kind === "command");
        const edit0 = items2.find((it) => it.kind === "file");
        const assistItems = items2.filter((it) => it.kind === "assistant");
        check("5.13.x JSONL 解析用户图片附件", Boolean(user0 && Array.isArray(user0.attachments) && user0.attachments.some((a) => String((a && (a.path || a.label)) || a).includes("bug.png"))), JSON.stringify(user0));
        check("5.13.x JSONL 解析 reasoning 思考过程", Boolean(reasoning0 && reasoning0.text.includes("定位报错行号")), JSON.stringify(reasoning0));
        check(
          "5.13.x JSONL 配对 function_call + function_call_result 并提取 toolResult（忽略 [object Object]）与失败态",
          Boolean(cmd0 && cmd0.status === "failed" && cmd0.output && cmd0.output.includes("FAIL src/calc.test.js") && !cmd0.output.includes("[object Object]") && edit0 && String(edit0.filePath || edit0.summary).includes("calc.js")),
          JSON.stringify({ cmd0, edit0 })
        );
        check(
          "按 conversationRequestId 聚合多步积分消耗（0.03+0.05+0.04+0.12=0.24）",
          assistItems.length >= 2 && Math.abs(assistItems[0].credit - 0.24) < 0.001 && assistItems[0].model === "DeepSeek-V4.1-Flash" && assistItems[1].credit === 0.09,
          JSON.stringify(assistItems)
        );

        const ren2 = await (await fetch(`http://127.0.0.1:${port2}/api/rename?workspace=${encodeURIComponent(process.cwd())}&session_id=${sid}&title=${encodeURIComponent("重命名落库验证")}`, { method: "POST" })).json();
        check("/api/rename 同步回写 workbuddy.db custom_title", ren2.ok === true && ren2.dbUpdated === 1, JSON.stringify(ren2));

        const opt2 = await (await fetch(`http://127.0.0.1:${port2}/api/options?fresh=1`)).json();
        const optIds = [];
        let targetSessionObj = null;
        for (const p of (opt2.projects || [])) for (const s of (p.sessions || [])) { optIds.push(s.id); if (s.id === sid) targetSessionObj = s; }
        for (const s of (opt2.unassigned || [])) { optIds.push(s.id); if (s.id === sid) targetSessionObj = s; }
        check(
          "/api/options 过滤已删/归档/mac临时目录、读取新标题且透出 model/effort/contextWindow 供点击预填",
          optIds.includes(sid) &&
            !optIds.includes(sidDeleted) &&
            !optIds.includes(sidArchived) &&
            !optIds.includes("sid-mac-tmp") &&
            targetSessionObj &&
            targetSessionObj.title === "重命名落库验证" &&
            targetSessionObj.model === "deepseek-v4.1-flash" &&
            targetSessionObj.effort === "enabled" &&
            targetSessionObj.contextWindow === 300000,
          JSON.stringify(targetSessionObj)
        );

        const ses2 = await (await fetch(`http://127.0.0.1:${port2}/api/sessions?all=1`)).json();
        const sesIds = (ses2.sessions || []).map((s) => s.id);
        check("/api/sessions 过滤已删除和已归档会话", sesIds.includes(sid) && !sesIds.includes(sidDeleted) && !sesIds.includes(sidArchived), JSON.stringify(sesIds));

        const upd2 = await (await fetch(`http://127.0.0.1:${port2}/api/update-config?key=${encodeURIComponent(b2.key)}&session_id=${sid}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ model: "glm-5.4", effort: "disabled", context_window: "300000" }),
        })).json();
        const q2AfterCfg = await (await fetch(`http://127.0.0.1:${port2}/api/quota?key=${encodeURIComponent(b2.key)}&session_id=${sid}&refresh=1`)).json();
        check("/api/update-config 实时切换模型/思考/上下文并回写 workbuddy.db", upd2.ok === true && upd2.model === "glm-5.4" && upd2.effort === "disabled" && upd2.context_window === 300000 && upd2.dbUpdated === 1 && q2AfterCfg.context.size === 300000, JSON.stringify({ upd2, ctx: q2AfterCfg.context }));

        // /api/send-chat TTL: 新鲜 last-conv.json 允许直发；过期 last-conv.json 必须拒绝（防串发）
        try { fs.unlinkSync(path.join(tmpState, "active-conv-focus.json")); } catch {}
        const sampleConvId = "aaaa1111-2222-3333-4444-555566667777";
        fs.writeFileSync(path.join(tmpState, "last-conv.json"), JSON.stringify({ conversationId: sampleConvId, updatedAt: Date.now() }), "utf8");
        const scFresh = await (await fetch(`http://127.0.0.1:${port2}/api/send-chat?bind_id=${encodeURIComponent(b2.binding_id)}`, { method: "POST" })).json();
        check("/api/send-chat 新鲜 last-conv.json 直发正常", scFresh.ok === true && scFresh.dryRun === true && scFresh.convId === sampleConvId, JSON.stringify(scFresh));

        fs.writeFileSync(path.join(tmpState, "last-conv.json"), JSON.stringify({ conversationId: sampleConvId, updatedAt: Date.now() - 300_000 }), "utf8");
        const scStale = await (await fetch(`http://127.0.0.1:${port2}/api/send-chat?bind_id=${encodeURIComponent(b2.binding_id)}`, { method: "POST" })).json();
        check("/api/send-chat 拒绝过期 last-conv.json（返回 staleConv: true 防盲发串台）", scStale.ok === false && scStale.staleConv === true, JSON.stringify(scStale));
      } else {
        check("桌面端历史提取服务启动", false);
      }
      child2.kill("SIGTERM");
      try { fs.rmSync(fakeWb, { recursive: true, force: true }); } catch {}

      // ---- 5) wb-gateway.mjs 单元测试（ACP 传图、Junction 自愈、cleanup、认证校验、增量同步） ----
      const gwPath = path.resolve(path.dirname(serverPath), "..", "..", "skills", "workbuddy", "scripts", "wb-gateway.mjs");
      const gwMod = await import(pathToFileURL(gwPath).href);

      // 5a) ACP 多图块构建与 fail-closed 校验
      const imgTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-img-smoke-"));
      try {
        const pngFile = path.join(imgTmp, "tiny.png");
        const txtFile = path.join(imgTmp, "bad.txt");
        // 最小合法 1x1 PNG bytes
        fs.writeFileSync(pngFile, Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64"));
        fs.writeFileSync(txtFile, "not an image", "utf8");
        const okBlk = gwMod.buildPromptContentBlocks("分析截图", [pngFile]);
        check(
          "wb-gateway buildPromptContentBlocks 正确生成官方 ACP image 内容块",
          okBlk.ok === true && okBlk.blocks.length === 2 && okBlk.blocks[1].type === "image" && okBlk.blocks[1].mimeType === "image/png" && okBlk.blocks[1].data.length > 20,
          JSON.stringify(okBlk)
        );
        const missBlk = gwMod.buildPromptContentBlocks("x", [path.join(imgTmp, "nope.png")]);
        check("wb-gateway 缺图时 fail-closed 返回 BAD_IMAGE", missBlk.ok === false && missBlk.code === "BAD_IMAGE" && /not found/i.test(missBlk.error), JSON.stringify(missBlk));
        const badExtBlk = gwMod.buildPromptContentBlocks("x", [txtFile]);
        check("wb-gateway 不支持格式 fail-closed 返回 BAD_IMAGE", badExtBlk.ok === false && badExtBlk.code === "BAD_IMAGE" && /Unsupported image format/i.test(badExtBlk.error), JSON.stringify(badExtBlk));
      } finally {
        try { fs.rmSync(imgTmp, { recursive: true, force: true }); } catch {}
      }

      // 5b) ensureProjectsJunction 创建、幂等与保护非空实体目录
      const jTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-junc-smoke-"));
      try {
        const desktopProj = path.join(jTmp, "desktop-projects");
        const cbHome1 = path.join(jTmp, "cbhome1");
        const j1 = gwMod.ensureProjectsJunction(cbHome1, desktopProj);
        const j2 = gwMod.ensureProjectsJunction(cbHome1, desktopProj);
        check("ensureProjectsJunction 首次建联接且二次幂等", j1.ok === true && j1.status === "created" && j2.ok === true && j2.status === "linked", JSON.stringify({ j1, j2 }));

        const cbHome2 = path.join(jTmp, "cbhome2");
        fs.mkdirSync(path.join(cbHome2, "projects", "existing-repo"), { recursive: true });
        const j3 = gwMod.ensureProjectsJunction(cbHome2, desktopProj);
        check("ensureProjectsJunction 不破坏已有非空实体目录", j3.ok === true && j3.status === "non_empty_dir_kept", JSON.stringify(j3));
      } finally {
        try { fs.rmSync(jTmp, { recursive: true, force: true }); } catch {}
      }

      // 5c) cleanupRuntimeArtifacts 清理死网关与过期临时产物
      const prevStateEnv = process.env.WORKBUDDY_STATE_DIR;
      const clTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-clean-smoke-"));
      process.env.WORKBUDDY_STATE_DIR = clTmp;
      try {
        fs.writeFileSync(path.join(clTmp, "gateways.json"), JSON.stringify({ "19999": { pid: 9999999, port: 19999, cwd: "C:\\repo\\dead" } }), "utf8");
        const oldEv = path.join(clTmp, "wb-events-old.jsonl");
        fs.writeFileSync(oldEv, "{}\n", "utf8");
        const oldTime = new Date(Date.now() - 48 * 3600 * 1000);
        fs.utimesSync(oldEv, oldTime, oldTime);
        const clRes = gwMod.cleanupRuntimeArtifacts({ maxAgeHours: 1, keep: 0 });
        check("cleanupRuntimeArtifacts 清理死网关与过期临时文件", clRes.ok === true && clRes.prunedGateways === 1 && clRes.removedFiles >= 1 && !fs.existsSync(oldEv), JSON.stringify(clRes));
      } finally {
        if (prevStateEnv === undefined) delete process.env.WORKBUDDY_STATE_DIR;
        else process.env.WORKBUDDY_STATE_DIR = prevStateEnv;
        try { fs.rmSync(clTmp, { recursive: true, force: true }); } catch {}
      }

      // 5d) ACP 双向权限应答策略（plan 只读拦截写操作 + execute 放行测试并拦截危险 git）
      const pAllowRo = gwMod.decideAcpPermission({ options: [{ optionId: "allow" }, { optionId: "reject" }], toolCall: { _meta: { "codebuddy.ai/toolName": "Bash" }, rawInput: { command: "git status && git diff --stat" } } }, "plan");
      const pDenyWrite = gwMod.decideAcpPermission({ options: [{ optionId: "allow" }, { optionId: "reject" }], toolCall: { _meta: { "codebuddy.ai/toolName": "Edit" }, rawInput: { file_path: "a.js" } } }, "plan");
      const pDenyBashMut = gwMod.decideAcpPermission({ options: [{ optionId: "allow" }, { optionId: "reject" }], toolCall: { _meta: { "codebuddy.ai/toolName": "Bash" }, rawInput: { command: "rm -rf dist && echo x > a.txt" } } }, "plan");
      const pExecTest = gwMod.decideAcpPermission({ options: [{ optionId: "allow" }, { optionId: "reject" }], toolCall: { _meta: { "codebuddy.ai/toolName": "Bash" }, rawInput: { command: "npm test" } } }, "acceptEdits");
      const pExecDanger = gwMod.decideAcpPermission({ options: [{ optionId: "allow" }, { optionId: "reject" }], toolCall: { _meta: { "codebuddy.ai/toolName": "Bash" }, rawInput: { command: "git reset --hard HEAD~1" } } }, "acceptEdits");
      const pAllowMacRo = gwMod.decideAcpPermission({ options: [{ optionId: "allow" }, { optionId: "reject" }], toolCall: { _meta: { "codebuddy.ai/toolName": "Bash" }, rawInput: { command: "sw_vers && uname -m && git rev-list --count HEAD" } } }, "plan");
      check(
        "ACP 权限策略在 plan 放行只读命令（含 macOS 与 git rev-list）、拦截写工具/写命令，在 execute 放行测试并拦截危险 git",
        pAllowRo.allow === true && pAllowRo.optionId === "allow" &&
          pAllowMacRo.allow === true && pAllowMacRo.optionId === "allow" &&
          pDenyWrite.allow === false && pDenyWrite.optionId === "reject" &&
          pDenyBashMut.allow === false && pDenyBashMut.optionId === "reject" &&
          pExecTest.allow === true && pExecTest.optionId === "allow" &&
          pExecDanger.allow === false && pExecDanger.optionId === "reject",
        JSON.stringify({ pAllowRo, pAllowMacRo, pDenyWrite, pDenyBashMut, pExecTest, pExecDanger })
      );

      // 5d2) 多步 usage_update 双事件累计积分防覆写
      const cAcc = gwMod.createCreditAccumulator();
      gwMod.ingestUsageUpdateCredit(cAcc, { cost: { amount: 0.1 }, _meta: { "codebuddy.ai/requestId": "req-1", "codebuddy.ai/messageId": "m1", usage: { credit: 0.1 }, "codebuddy.ai/requestCredits": { "req-1": 0.1 } } });
      gwMod.ingestUsageUpdateCredit(cAcc, { _meta: { "codebuddy.ai/requestId": "req-1", "codebuddy.ai/messageId": "m1", usage: { credit: 0.1 } } });
      gwMod.ingestUsageUpdateCredit(cAcc, { cost: { amount: 0.5 }, _meta: { "codebuddy.ai/requestId": "req-1", "codebuddy.ai/messageId": "m2", usage: { credit: 0.5 }, "codebuddy.ai/requestCredits": { "req-1": 12.5 } } });
      gwMod.ingestUsageUpdateCredit(cAcc, { _meta: { "codebuddy.ai/requestId": "req-1", "codebuddy.ai/messageId": "m2", usage: { credit: 0.5 } } });
      const finalCred = gwMod.finalizeAccumulatedCredit(cAcc);
      check("多步 usage_update 累计积分不被单步事件覆写", Math.abs(finalCred - 12.5) < 0.001, "got=" + finalCred);

      // 5e) 桌面端插话增量对比回归
      const diskTurns = [
        { lineNo: 3, role: "user", text: "记住标记 SYNC-TOKEN-42", fp: gwMod.turnFingerprint("user", "记住标记 SYNC-TOKEN-42") },
        { lineNo: 6, role: "assistant", text: "收到", fp: gwMod.turnFingerprint("assistant", "收到") },
        { lineNo: 20, role: "user", text: "111", fp: gwMod.turnFingerprint("user", "111") },
        { lineNo: 24, role: "assistant", text: "收到 111，建议回复 SYNC-ACK-V2", fp: gwMod.turnFingerprint("assistant", "收到 111，建议回复 SYNC-ACK-V2") },
        { lineNo: 25, role: "user", text: "下一轮测试", fp: gwMod.turnFingerprint("user", "下一轮测试") },
        { lineNo: 28, role: "assistant", text: "SYNC-ACK-V2", fp: gwMod.turnFingerprint("assistant", "SYNC-ACK-V2") },
      ];
      const replayedStale = [
        { role: "user", text: "记住标记 SYNC-TOKEN-42" },
        { role: "assistant", text: "收到" },
        { role: "user", text: "You are the Principal Software Engineer\n\nSpecification follows:\n---\n下一轮测试" },
        { role: "assistant", text: "SYNC-ACK-V2" },
      ];
      const missing1 = gwMod.computeMissingExternalTurns(diskTurns, replayedStale, []);
      check("增量对比精准检出桌面端中途插入的 2 条回合", missing1.length === 2 && missing1[0].lineNo === 20 && missing1[1].lineNo === 24, JSON.stringify(missing1));
      const rem = gwMod.buildExternalSyncReminder(missing1);
      check("外部同步提示词使用 system-reminder 且包含缺失内容", rem.startsWith('<system-reminder data-role="external-desktop-sync">') && rem.includes("[User]: 111") && rem.includes("SYNC-ACK-V2"), rem);
      const missing2 = gwMod.computeMissingExternalTurns(diskTurns, replayedStale, [20, 24]);
      check("已同步过的桌面端回合不会重复注入", missing2.length === 0, JSON.stringify(missing2));
      const replayedFull = [...replayedStale, { role: "user", text: "<system-reminder>x</system-reminder><user_query>111</user_query>" }, { role: "assistant", text: "收到 111，建议回复 SYNC-ACK-V2" }];
      const missing3 = gwMod.computeMissingExternalTurns(diskTurns, replayedFull, []);
      check("网关冷加载已包含全部回合时零注入", missing3.length === 0, JSON.stringify(missing3));

      // ---- 6) telemetry-hook.mjs 单元测试（防串台 + 零 Token 横幅注入与去重 + 日志轮转） ----
      const hookPath = path.resolve(path.dirname(serverPath), "..", "..", "skills", "workbuddy", "scripts", "telemetry-hook.mjs");
      const hookState = fs.mkdtempSync(path.join(os.tmpdir(), "wb-hook-smoke-"));
      try {
        // 6a) 仅在 /workbuddy 更新 last-conv.json（含 UTF-8 BOM 容错），且裸 /workbuddy 写入 openConfigAt
        execFileSync(process.execPath, [hookPath], {
          input: "\uFEFF" + JSON.stringify({ conversationId: "aaaa-1111", lastUserInput: "<USER_REQUEST>/workbuddy</USER_REQUEST><ADDITIONAL_METADATA>x</ADDITIONAL_METADATA>" }),
          env: Object.assign({}, process.env, { WORKBUDDY_STATE_DIR: hookState }),
          encoding: "utf8",
        });
        const focusBare = JSON.parse(fs.readFileSync(path.join(hookState, "active-conv-focus.json"), "utf8"));
        execFileSync(process.execPath, [hookPath], {
          input: JSON.stringify({ conversationId: "bbbb-2222", lastUserInput: "帮我看一下单元测试失败原因" }),
          env: Object.assign({}, process.env, { WORKBUDDY_STATE_DIR: hookState }),
          encoding: "utf8",
        });
        const focusNormal = JSON.parse(fs.readFileSync(path.join(hookState, "active-conv-focus.json"), "utf8"));
        const lc = JSON.parse(fs.readFileSync(path.join(hookState, "last-conv.json"), "utf8"));
        check(
          "telemetry-hook 仅在 /workbuddy 更新 last-conv.json（防串会话）且裸 /workbuddy 写入 openConfigAt",
          lc.conversationId === "aaaa-1111" && Number(focusBare.openConfigAt) > 0 && Number(focusNormal.openConfigAt || 0) === 0,
          JSON.stringify({ lc, focusBare, focusNormal })
        );

        // 6b) 零 Token 后台完成横幅 + 自动重连上下文注入（A/B 各自重连，未绑定 C 静默）
        const nowSec = Math.floor(Date.now() / 1000);
        fs.writeFileSync(path.join(hookState, "status.json"), JSON.stringify({
          schema_version: 2,
          active_key: "conv-aaaa-1111",
          runs: {
            "conv-aaaa-1111": {
              conv_id: "conv-aaaa-1111",
              run_id: "run-999",
              workspace: "C:\\repo\\proj-a",
              project_name: "proj-a",
              session_id: "sid-a",
              session_title: "A任务",
              status: "done",
              mode: "execute",
              model: "deepseek-v4.1-flash",
              effort: "high",
              duration_s: 12,
              credit: 12.5,
              git_status: " M src/app.ts",
              finished_at: nowSec - 5,
            },
            "conv-bbbb-2222": {
              conv_id: "conv-bbbb-2222",
              run_id: "run-888",
              workspace: "C:\\repo\\proj-b",
              project_name: "proj-b",
              session_id: "sid-b",
              session_title: "B任务",
              status: "ready",
              mode: "resume",
              model: "glm-5.4",
              effort: "low",
              finished_at: nowSec - 600,
            },
          },
        }), "utf8");
        const out1 = execFileSync(process.execPath, [hookPath], {
          input: JSON.stringify({ conversationId: "aaaa-1111", lastUserInput: "继续", invocationNum: 0 }),
          env: Object.assign({}, process.env, { WORKBUDDY_STATE_DIR: hookState }),
          encoding: "utf8",
        });
        const j1 = JSON.parse(out1);
        const bannerText = j1 && j1.injectSteps && j1.injectSteps[0] && j1.injectSteps[0].systemMessage && j1.injectSteps[0].systemMessage.systemMessage;
        const expectedRunner = process.platform === "win32" ? "run-workbuddy.ps1" : "run-workbuddy.sh";
        const expectedConvFlag = process.platform === "win32" ? "-ConvId" : "--conv-id";
        check(
          "telemetry-hook 零 Token 注入完成横幅与按平台适配的 A 对话自动重连上下文且不含 user_markdown",
          Boolean(
            bannerText &&
              bannerText.includes("WorkBuddy 执行完成") &&
              bannerText.includes("12.5") &&
              bannerText.includes("WorkBuddy 协同自动重连") &&
              bannerText.includes("sid-a") &&
              bannerText.includes(expectedRunner) &&
              bannerText.includes(expectedConvFlag) &&
              !out1.includes("user_markdown")
          ),
          out1
        );
        const out2 = execFileSync(process.execPath, [hookPath], {
          input: JSON.stringify({ conversationId: "aaaa-1111", lastUserInput: "继续", invocationNum: 0 }),
          env: Object.assign({}, process.env, { WORKBUDDY_STATE_DIR: hookState }),
          encoding: "utf8",
        });
        const j2 = JSON.parse(out2);
        const msg2 = j2 && j2.injectSteps && j2.injectSteps[0] && j2.injectSteps[0].systemMessage && j2.injectSteps[0].systemMessage.systemMessage;
        check("telemetry-hook 完成横幅严格去重，同时持续保留 A 对话自动重连提示", Boolean(msg2 && !msg2.includes("WorkBuddy 执行完成") && msg2.includes("WorkBuddy 协同自动重连") && msg2.includes("sid-a")), out2);

        const outB = execFileSync(process.execPath, [hookPath], {
          input: JSON.stringify({ conversationId: "bbbb-2222", lastUserInput: "帮我看下", invocationNum: 0 }),
          env: Object.assign({}, process.env, { WORKBUDDY_STATE_DIR: hookState }),
          encoding: "utf8",
        });
        const outC = execFileSync(process.execPath, [hookPath], {
          input: JSON.stringify({ conversationId: "cccc-3333", lastUserInput: "随便聊聊", invocationNum: 0 }),
          env: Object.assign({}, process.env, { WORKBUDDY_STATE_DIR: hookState }),
          encoding: "utf8",
        });
        const focusAfterC = JSON.parse(fs.readFileSync(path.join(hookState, "active-conv-focus.json"), "utf8"));
        check(
          "telemetry-hook B 对话自动重连 sid-b，未绑定 C 对话完全静默且刷新焦点为 bound=false",
          outB.includes("sid-b") && !outB.includes("sid-a") && outC.trim() === "{}" && focusAfterC.convKey === "conv-cccc-3333" && focusAfterC.bound === false,
          JSON.stringify({ outB, outC, focusAfterC })
        );

        // 6c) telemetry.jsonl 超 128KB 自动轮转
        const telFile = path.join(hookState, "telemetry.jsonl");
        const bigLine = JSON.stringify({ at: Date.now(), pad: "x".repeat(600) }) + "\n";
        fs.writeFileSync(telFile, bigLine.repeat(260), "utf8");
        execFileSync(process.execPath, [hookPath], {
          input: JSON.stringify({ conversationId: "cccc-3333", lastUserInput: "hi", invocationNum: 0 }),
          env: Object.assign({}, process.env, { WORKBUDDY_STATE_DIR: hookState }),
          encoding: "utf8",
        });
        const rotatedLines = fs.readFileSync(telFile, "utf8").split(/\r?\n/).filter(Boolean);
        check("telemetry.jsonl 超 128KB 自动轮转至 250 行", rotatedLines.length <= 250, "lines=" + rotatedLines.length);
      } finally {
        try { fs.rmSync(hookState, { recursive: true, force: true }); } catch {}
      }

      // ---- 7) wb-gateway resolveSpaceIdForCwd + sync-db space_id 分组解析与回填 ----
      const spaceTmp = fs.mkdtempSync(path.join(os.tmpdir(), "wb-space-smoke-"));
      try {
        const { DatabaseSync } = await import("node:sqlite");
        const spaceDbPath = path.join(spaceTmp, "workbuddy.db");
        const sdb = new DatabaseSync(spaceDbPath);
        sdb.exec(`CREATE TABLE spaces (
          id TEXT PRIMARY KEY, name TEXT, primary_folder_path TEXT, create_folder_path TEXT,
          status TEXT, deleted_at INTEGER, created_at INTEGER, updated_at INTEGER, last_activity_at INTEGER
        )`);
        sdb.exec(`CREATE TABLE space_folders (
          space_id TEXT, path TEXT, sort_order INTEGER, type TEXT, display_name TEXT
        )`);
        sdb.exec(`CREATE TABLE sessions (
          id TEXT PRIMARY KEY, cwd TEXT NOT NULL, user_id TEXT NOT NULL, title TEXT, custom_title TEXT,
          status TEXT NOT NULL DEFAULT 'completed', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
          last_activity_at INTEGER, deleted_at INTEGER, is_playground INTEGER NOT NULL DEFAULT 0,
          source_mode TEXT, is_background_automation INTEGER, mode TEXT, model TEXT, permission_mode TEXT,
          use_sandbox_cli INTEGER, addon_selection TEXT, context_window INTEGER, thought_level TEXT,
          transport TEXT NOT NULL DEFAULT 'local', unread INTEGER NOT NULL DEFAULT 0, space_id TEXT
        )`);
        const projANative = path.join(spaceTmp, "proj-a");
        const projAStored = process.platform === "win32" ? projANative.replace(/\//g, "\\") : (projANative + "/");
        sdb.prepare("INSERT INTO spaces VALUES ('sp-active','proj-a',NULL,?,'active',-1,10,10,10)").run(projAStored);
        sdb.prepare("INSERT INTO spaces VALUES ('sp-win','proj-win',NULL,?,'active',-1,10,10,10)").run("C:\\repo\\win-demo");
        sdb.prepare("INSERT INTO spaces VALUES ('sp-deleted','proj-del',NULL,?,'active',1700000000000,10,10,10)").run("C:\\repo\\proj-del");
        sdb.prepare("INSERT INTO spaces VALUES ('sp-folder','proj-b',NULL,NULL,'active',NULL,10,10,10)").run();
        sdb.prepare("INSERT INTO space_folders VALUES ('sp-folder','/workspace/proj-b/',0,'local','proj-b')").run();
        sdb.prepare("INSERT INTO sessions (id,cwd,user_id,title,status,created_at,updated_at,is_playground,space_id) VALUES ('s-sibling','/workspace/proj-c','u1','sib','completed',1,1,0,'sp-active')").run();
        sdb.prepare("INSERT INTO sessions (id,cwd,user_id,title,status,created_at,updated_at,is_playground,space_id) VALUES ('s-keep',?,'u1','keep','completed',1,1,0,'sp-custom')").run(projANative.replace(/\\/g, "/"));
        sdb.prepare("INSERT INTO sessions (id,cwd,user_id,title,status,created_at,updated_at,is_playground,space_id) VALUES ('s-orphan',?,'u1','orphan','completed',1,1,0,NULL)").run(projANative.replace(/\\/g, "/"));

        const rSpace = gwMod.resolveSpaceIdForCwd(sdb, "c:/repo/win-demo/");
        const rDel = gwMod.resolveSpaceIdForCwd(sdb, "C:/repo/proj-del");
        const rFolder = gwMod.resolveSpaceIdForCwd(sdb, "/workspace/proj-b");
        const rSib = gwMod.resolveSpaceIdForCwd(sdb, "/workspace/proj-c");
        check(
          "resolveSpaceIdForCwd 支持 spaces 归一化路径匹配、跳过已删分组、space_folders 与同 cwd 会话兜底",
          rSpace === "sp-win" && rDel === null && rFolder === "sp-folder" && rSib === "sp-active",
          JSON.stringify({ rSpace, rDel, rFolder, rSib })
        );
        sdb.close();

        const syncNew = JSON.parse(execFileSync(process.execPath, [gwPath, "sync-db", "--session", "s-new-1", "--cwd", projANative, "--title", "新会话", "--db", spaceDbPath], { encoding: "utf8" }).trim());
        const syncOrphan = JSON.parse(execFileSync(process.execPath, [gwPath, "sync-db", "--session", "s-orphan", "--cwd", projANative, "--db", spaceDbPath], { encoding: "utf8" }).trim());
        const syncKeep = JSON.parse(execFileSync(process.execPath, [gwPath, "sync-db", "--session", "s-keep", "--cwd", projANative, "--db", spaceDbPath], { encoding: "utf8" }).trim());
        const pgDirNative = path.join(spaceTmp, "WorkBuddy", "2026-12-21-15-50-00");
        const syncPg = JSON.parse(execFileSync(process.execPath, [gwPath, "sync-db", "--session", "s-pg-1", "--cwd", pgDirNative, "--title", "独立任务测试", "--db", spaceDbPath], { encoding: "utf8" }).trim());
        const vdb = new DatabaseSync(spaceDbPath, { readOnly: true });
        const rowNew = vdb.prepare("SELECT space_id, is_playground FROM sessions WHERE id = 's-new-1'").get();
        const rowOrphan = vdb.prepare("SELECT space_id FROM sessions WHERE id = 's-orphan'").get();
        const rowKeep = vdb.prepare("SELECT space_id FROM sessions WHERE id = 's-keep'").get();
        const rowPg = vdb.prepare("SELECT space_id, is_playground FROM sessions WHERE id = 's-pg-1'").get();
        vdb.close();
        check(
          "sync-db 新建写入 space_id、自动回填缺失 space_id、不覆盖已有分组且独立任务写入 is_playground=1",
          syncNew.ok === true && rowNew && rowNew.space_id === "sp-active" && rowNew.is_playground === 0 &&
            syncOrphan.ok === true && rowOrphan && rowOrphan.space_id === "sp-active" &&
            syncKeep.ok === true && rowKeep && rowKeep.space_id === "sp-custom" &&
            syncPg.ok === true && syncPg.isPlayground === true && rowPg && rowPg.is_playground === 1 && rowPg.space_id === null,
          JSON.stringify({ syncNew, rowNew, syncOrphan, rowOrphan, syncKeep, rowKeep, syncPg, rowPg })
        );
      } finally {
        try { fs.rmSync(spaceTmp, { recursive: true, force: true }); } catch {}
      }

      // ---- 8) wb-gateway formatHeartbeatLine 后台心跳进度格式化 ----
      const hbBase = 1700000000000;
      const hbActive = gwMod.formatHeartbeatLine({
        startedAt: hbBase,
        lastActivityAt: hbBase + 117000,
        thoughtTurns: 12,
        toolCalls: 25,
        textChars: 340,
        credit: 1.25,
        lastTool: "Grep",
      }, hbBase + 125000);
      const hbIdle = gwMod.formatHeartbeatLine({
        startedAt: hbBase,
        lastActivityAt: hbBase,
        thoughtTurns: 0,
        toolCalls: 0,
        textChars: 0,
        credit: 0,
        lastTool: "",
      }, hbBase + 75000);
      check(
        "formatHeartbeatLine 正确格式化活跃心跳与静默告警",
        hbActive.startsWith("==> [WorkBuddy] 运行中 2m05s |") &&
          hbActive.includes("思考 12") &&
          hbActive.includes("工具 25") &&
          hbActive.includes("输出 340 字") &&
          hbActive.includes("累计 1.25 积分") &&
          hbActive.includes("最近: Grep (8s 前)") &&
          hbIdle.startsWith("==> [WorkBuddy] 运行中 1m15s |") &&
          hbIdle.includes("静默 75s"),
        JSON.stringify({ hbActive, hbIdle })
      );
    } finally {
      child.kill("SIGTERM");
      try { fs.rmSync(tmpState, { recursive: true, force: true }); } catch {}
    }
  } else {
    child.kill("SIGTERM");
  }
}

console.log("");
console.log(failures === 0 ? "console-smoke: 全部通过" : "console-smoke: " + failures + " 项失败");
process.exit(failures === 0 ? 0 : 1);
