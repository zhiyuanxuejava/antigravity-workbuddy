---
name: workbuddy
description: >-
  仅当用户输入 /workbuddy 斜杠命令，或明确要求「交给 WorkBuddy / 开启协同」时启用（普通编码请求请勿自动激活，由 Antigravity 直接完成）。激活后由 Antigravity 负责发散探路、用人话对齐目标与边界、做独立终审；由 WorkBuddy (CodeBuddy Agent) 负责自主工程实现与现场自测闭环。
---

# Antigravity × WorkBuddy 协同技能 (`/workbuddy`)

> **分工原则**：Antigravity 管 `Why & What`（产品发散、人话沟通、架构边界、终审把关），WorkBuddy 管 `How`（工程设计、编码、现场自测闭环）。未获用户允许时，Antigravity 不自己改业务源码。

> **执行通道（已实测锁定）**：全部走官方本地网关 `codebuddy --serve` 的原生 **ACP 协议（`/api/v1/acp`）+ SSE**，支持原生 `session/load` 原位续聊、热切模型/思考深度/上下文窗口/权限模式（含 RPC 生效校验与 `config_warnings`）、多图直传（`-Image`）、写锁冲突队列投递、独立持久化登录态（5.13+ 官方 `CODEBUDDY_AUTH_FILE_PATH`）以及任务后自动同步桌面端 `workbuddy.db`。桌面版仅打包 `codebuddy-lite-wb.mjs`，`codebuddy -p` 在无头路径会静默挂起——**禁止尝试用 `-p` 执行任务**。

---

## Phase 0：右侧控制台选单与一步绑定

1. **右侧选单优先，不在左侧弹 `ask_question`**
   - **快捷通道（不依赖控制台）**：若用户消息里直接给出了**绝对路径**（如 `D:\repo\app`、`/home/me/app`）与需求，跳过选单：
     1) 一次 `set-status -Status ready -WorkspaceDir "<该路径>" -ConvId "conv-<当前对话ID>"`；
     2) **直接进入 Phase 3 的 `execute`**。
     > **禁止**在这条路径上先跑 `doctor`、`list-sessions`、`show-session` 或写任务书——每一步都是 10~15 秒的等待，用户只想要结果。
   - **裸 `/workbuddy`（无 `[表单已选]`、无路径）**：不调 `ask_question`，回一句引导 + 胶囊：
     `[WorkBuddy 控制台](sidecar://workbuddy-collaborator/workbuddy-console/)`
     同时告诉用户可以改走快捷通道：`/workbuddy <工作区绝对路径> <需求>`。

> **`doctor` 使用纪律**：`doctor` 只在**明确怀疑环境有问题**（命令报错、退出码 5、找不到 node/CLI、目录联接异常）时运行，且默认不启动网关（秒级返回）。
> 禁止把 `doctor` 当作每次任务的例行前置步骤；也不要为它设置 45 秒以上的等待。

   - **`/workbuddy [表单已选]` 开头**：严禁再弹卡片，直接提取 `项目`、`路径`、`会话ID`、`会话名`、`模式`、`模型`、`思考深度`、`上下文`（以及可选 `续聊方式="fork"`），一步绑定：
     - 仅当消息带 `[控制台已同步]` 时，说明控制台已落盘，**本轮禁止再调 run_command**，回 1~2 句确认即可（若携带 `续聊方式="fork"`，说明首轮将以 Fork 分叉新建会话，不影响原记录）。
     - 否则执行唯一一次 `set-status`：
       ```
       <PS_EXE> -NoProfile -ExecutionPolicy Bypass -File "<USER_HOME>\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" set-status -Status ready -WorkspaceDir "<路径>" -ConvId "conv-<当前对话ID>" -Project "<项目名>" -Session "<会话ID或空>" -SessionTitle "<会话名或空>" -Model "<模型或空>" -Effort "<effort或空>" -ContextWindow "<上下文或空>"
       ```
     - 思考深度映射：`disabled`→`关闭 · Off`、`minimal`→`极简 · Minimal`、`low`→`低 · Low`、`medium`→`中 · Medium`、`high`→`高 · High`、`xhigh`→`超高 · XHigh`、`max`→`极高 · Max`、`enabled`→`开启 · On`
     - **`模式="antigravity-only"`（仅用 Antigravity）**：完成这唯一一次 `set-status` 后，**后续所有实现都由 Antigravity 独立完成，严禁调用 `execute` / `review` / `resume` / `fork`**（执行器自身也会以退出码 `5` 硬拦截），直至用户再次显式输入 `/workbuddy` 切回协同模式。
2. **选中老会话**：先 `show-session` 读历史并同步控制台（一次命令完成两件事）：
   ```
   <PS_EXE> -NoProfile -ExecutionPolicy Bypass -File "<USER_HOME>\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" show-session -Session "<会话ID>" -WorkspaceDir "<路径>" -Turns 8 -ConvId "conv-<当前对话ID>" -Model "<模型或空>" -Effort "<effort或空>" -ContextWindow "<上下文或空>"
   ```
   读完后用 3~5 行确认，并提示 `👉 点击打开右侧控制台：[WorkBuddy 控制台](sidecar://workbuddy-collaborator/workbuddy-console/)`。
   > **原位续聊与分叉**：默认传入 `-Session "<会话ID>"` 走 `resume`（ACP `session/load` 原位追加写入同一 `.jsonl` 并更新 `workbuddy.db`）；若用户选择 `续聊方式="fork"`，首轮改走 `fork -Session "<会话ID>"` 导入历史到全新会话，后续再沿新会话 ID 原位续聊。也支持 `resume -Last` 自动续聊最近会话、`<OutputFile>.session_id` 伴随文件自动衔接，以及 `list-sessions -All / -Unassigned / -Offset <n>` 翻页查询。
3. **退出**：用户说「退出 `/workbuddy`」时执行 `set-status -Status exited -WorkspaceDir "<路径>" -ConvId "conv-<当前对话ID>"`，仅在退出码为 0 时确认成功（任务运行中会拒绝退出）。
4. **首次使用与持久化登录**：若 `execute/review/resume` 退出码为 `4`，说明模型调用被拒（未登录）。用户可直接在右侧控制台点「一键获取登录链接」，或由 Antigravity 运行：
   ```
   <PS_EXE> -NoProfile -ExecutionPolicy Bypass -File "<USER_HOME>\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" login
   ```
   把返回的一次性链接原样贴给用户，等其在浏览器完成登录后再继续。WorkBuddy 5.13+ 会将凭证保存在独立隔离文件 `cbhome/auth/workbuddy-gateway.info`，跨重启持久有效且绝不干扰桌面端登录态。

<!-- WORKBUDDY_LIVE_OPTIONS_START -->
- (not synced yet)
<!-- WORKBUDDY_LIVE_OPTIONS_END -->

---

## Phase 1：任务分级与任务书

0. **快车道（1 轮直达）**：目标明确、影响面清晰的轻量操作（调样式/改文案/修小 Bug/跑测试/查日志/只读审查）——**不写任务书、不等 Proceed**，直接用 `-Prompt` 单步执行。
1. **正式门禁**：跨模块功能、架构重构、多方案权衡、删除/覆盖/高风险配置改动，或用户明确要先看方案时，先只读摸排再出 `implementation_plan.md`。
2. **只读摸排**：只用只读工具（读文件、搜索、只读命令）摸清结构、约定与可复用模块；若工作区有 `AGENTS.md` 或 `.agents/state.md`，优先读取。
3. **方案卡片** `<Artifact Directory Path>/implementation_plan.md`（15~25 行，`UserFacing: true` + `RequestFeedback: true` 以渲染 **Proceed**），只写 4 块：
   - **目标与体验逻辑**：要解决什么、期望表现、输入输出规则；
   - **边缘情况与防坑**：异常输入、空状态、并发/状态同步、向后兼容；
   - **架构切入与红线**：工作区绝对路径、相关模块、技术栈约定、严禁触碰的目录；函数怎么拆交给 WorkBuddy；
   - **自测与验收标准**：必须跑通哪些 build/typecheck/lint/test；明确「未经要求禁止 git commit / push / reset --hard / checkout --」。
   - 顶部保留执行标记：`> 执行方式：用户确认后通过 run-workbuddy.ps1 交由 WorkBuddy 实现并现场自测` 与 `> 运行配置：model=<值|默认> | effort=<值|默认>`

---

## Phase 2：人工确认门禁（仅正式方案）

1. 用「人话」总结方案取舍，引导查看 `implementation_plan.md`，然后**停止工具调用等用户拍板**。
2. 用户点 **Proceed** 或明确确认前，**严禁调用 `execute`**。

---

## Phase 3：移交 WorkBuddy 执行 + 现场自测

字面量绝对路径调用（不要用变量拼接、不要 `&&`/`;`/`|` 串其他命令，保证 Always Allow 前缀永久生效；macOS/Linux 使用同目录 `run-workbuddy.sh`）：

```
<PS_EXE> -NoProfile -ExecutionPolicy Bypass -File "<USER_HOME>\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" execute "<工作区绝对路径>" "<implementation_plan.md 绝对路径>" "<输出摘要绝对路径>" -ConvId "conv-<当前对话ID>"
```

- **动态热切配置**：用户可在右侧控制台随时直接下拉切换模型、思考深度（含关闭/开启）和上下文窗口，结果实时写入 `status.json` 与 `workbuddy.db`；因此在常规续聊/执行时**不要硬编码旧的 `-Model` / `-Effort` / `-ContextWindow`**（仅在用户本轮口头指定覆盖时显式传入），让脚本自动读取右侧最新配置。若某模型不支持指定的思考档位或上下文窗口，网关会平滑降级并通过 `config_warnings` 明示。
- **轻量改动 / 短追问**：用 `-Prompt "<简洁指令>"` 替代 spec 文件，省一轮写入。
- **多图直传**：当用户发来设计稿、报错截图或 UI 对比图时，用 `-Image "<图片绝对路径>"`（可传多张，支持 `png/jpg/jpeg/webp/gif`，单张 ≤15MB，缺图或非法格式 fail-closed 退出码 `2`）随 ACP `session/prompt` 直传给 WorkBuddy。
- **只读审查与原位只读排查**：独立审查用 `review`（支持 `-Prompt`、`-Base <branch>`、`-Adversarial`）；在已有绑定会话内做只读检查/排查可加 `-ReadOnly`（如 `resume "<工作区>" -ReadOnly -Prompt "..." -Session "<会话ID>"`），在原位续聊的同时自动启用 ACP `mode=plan` 机械防写保护。
- **多对话自动重连**：当收到钩子注入的 `[WorkBuddy 协同自动重连 · conv-...]` 时，直接沿用其项目、会话与档位并传入 `-ConvId "conv-<当前对话ID>"` 执行或原位续聊，无需用户重新点击「应用配置」。
- **分支隔离**：`-Worktree`（要求 Git 仓库，非仓库直接失败，绝不降级写主工作区）；用完后 `cleanup-worktree "<path>" [-Force]` 清理。
- **结构化交付**：`-Structured`（默认按 `resources/report.schema.json` 约束并校验 JSON 输出）或 `-Schema <file>`（校验通过后将纯 JSON 写入 `-OutputFile`）。
- **伴随会话追踪（`*.session_id`）**：传入 `-OutputFile` 后，执行成功会自动在 `<OutputFile>.session_id` 记录真实会话 ID；后续 `resume`/`fork` 省略 `-Session` 时自动衔接该会话，新 `execute` 会自动重置避免串会话。
- **执行参数**：`WaitMsBeforeAsync: 10000`、`NotificationTimeoutSeconds: 240`。后台任务完成后，`PreInvocation` 钩子会在下一轮以零 Token 方式自动推送完成/中断横幅。
- 启动后告知用户已移交，并附一次胶囊 `[WorkBuddy 控制台](sidecar://workbuddy-collaborator/workbuddy-console/)`。
- **写锁冲突与自动队列**：当 WorkBuddy 桌面端正占用同一会话写锁时，网关默认先尝试通过官方 ACP 队列（`session/enqueue_followup` / `session/enqueue_message`）排队投递（可通过 `-NoQueueOnLock` 禁用）。若队列不可用仍返回退出码 `7`，**不要擅自关闭桌面端**，用 `ask_question` 给三选一：
  1. `(Recommended) 我去桌面端切到别的会话，然后原位重试`；
  2. `关闭桌面端后重试`（用户同意后由用户手动关闭）；
  3. `不关闭，改走 fork 分支新开会话`。
- **缓存维护**：如发现残留旧临时文件或死网关记录，可运行 `cleanup` 子命令清理（每次执行结束后也会自动滚动清理）。
- **未登录**：退出码 `4` → 走 Phase 0 第 4 步。

---

## Phase 4：独立终审与汇报

1. **零多余轮次**：脚本输出已带最终摘要 + `git status --short` + `git diff --stat` + `git diff HEAD` 内联预览；若现场自测全绿且 Diff 无越界，**直接交付，不要重复跑 `git status`/`git diff`**。
2. **信任现场自测**：已全绿的测试不要重跑；仅当 Diff 有疑点或 WorkBuddy 漏了关键验证时补跑。
3. **小返修**：简短问题用 `resume "<工作区>" -Prompt "<返修要求>" -Session "<会话ID>"`，最多 3 轮；**不要自己上手改业务源码**，除非用户明确要求。
4. **用「人话」汇报**：做好了什么、动了哪些文件（可点击 `file://` 链接）、构建/测试是否通过、是否有配置降级警告（`config_warnings`）、还有哪些风险。

---

## 退出码约定

| 码 | 含义 | 处理 |
|---|---|---|
| 0 | 成功 | 进入 Phase 4 |
| 1 | 执行失败（含模型报错） | 读日志与摘要后如实汇报 |
| 2 | 参数错误 / 缺图 / 非 Git 仓库 | 修正参数后重试 |
| 3 | 会话文件不存在 | 请用户重选会话 |
| 4 | 未登录（AUTH_REQUIRED） | 控制台一键登录或走 `login` 子命令 |
| 5 | 环境不满足 / `antigravity-only` 拦截 | 先修环境或切回协同模式 |
| 7 | 写锁被桌面端占用且无法排队 | 三选一 |
