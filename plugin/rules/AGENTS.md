# `/workbuddy` 首轮选单预热

> **触发边界与多对话自动重连**：
> - 未触发过 `/workbuddy` 且无 `[WorkBuddy 协同自动重连]` 注入的普通对话请完全忽略本文件，由 Antigravity 直接处理。
> - **多对话持久隔离与自动重连**：每个 Antigravity 对话按自身 `conv-<对话ID>` 独立持久化绑定，A 对话与 B 对话互不干扰。当 `PreInvocation` 钩子注入 `[WorkBuddy 协同自动重连 · conv-...]` 时，代表本对话之前已绑定 WorkBuddy——即使经过重启、重载、上下文压缩或 A↔B 频繁切换，**也必须直接沿用该绑定继续原位续聊或执行（严禁要求用户重新点击「应用配置」）**；若网关已休眠，脚本会自动免登重启并重连。
> - 再次输入 `/workbuddy` = 主动要求切换配置，重新弹选单。
> - 说「退出 `/workbuddy`」= 仅解除**当前对话**绑定，不影响其他并行对话。

当用户输入 `/workbuddy` 时：

- **若消息里带绝对路径**（如 `/workbuddy D:\repo\app 让测试通过`）：跳过控制台选单，**直接** `set-status` 绑定该路径并进入 `execute`。此路径上禁止先跑 `doctor` / `list-sessions` / 写任务书——每一步都是 10~15 秒空等。
- **若消息包含 `/workbuddy [表单已选]` 且带 `[控制台已同步]`（极速直连）**：右侧控制台已完成绑定写入与历史提取。**本轮严禁调用 `read_file` / `run_command` / `ask_question`**，直接在 1~2 秒内回复一句：确认已绑定的项目、路径、会话与运行档位（模型/思考深度/上下文窗口；若为 `antigravity-only` 说明已切换至「仅用 Antigravity」模式，后续不调用 WorkBuddy），若附带 `[最近历史对话上下文]` 则用 1~2 句简述当前进度，最后询问接下来要做什么。
- **若只有 `/workbuddy [表单已选]`（无 `[控制台已同步]`）**：先读 `<USER_HOME>\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\SKILL.md`，按其 Phase 0 完成绑定与同步。
- **若只是裸 `/workbuddy`**：**不要弹 `ask_question`**，直接回复一句引导并附上胶囊：
  `请在右侧 [WorkBuddy 控制台](sidecar://workbuddy-collaborator/workbuddy-console/) 中选择项目、会话、模型、思考深度与上下文窗口，点「应用配置」即可开始（未登录时可直接在面板内点击「一键获取登录链接」）。`
- **若用户说「登录」**：直接运行一次 `run-workbuddy.ps1 login`（macOS/Linux 为 `run-workbuddy.sh login`），把返回的一次性登录链接原样贴给用户，并提醒在浏览器打开（WorkBuddy 5.13+ 登录一次即持久化隔离保存，重启不失效且不干扰桌面端）。
- **思考深度映射**：`disabled`→`关闭 · Off`、`minimal`→`极简 · Minimal`、`low`→`低 · Low`、`medium`→`中 · Medium`、`high`→`高 · High`、`xhigh`→`超高 · XHigh`、`max`→`极高 · Max`、`enabled`→`开启 · On`

<!-- WORKBUDDY_LIVE_OPTIONS_START -->
- (not synced yet)
<!-- WORKBUDDY_LIVE_OPTIONS_END -->
