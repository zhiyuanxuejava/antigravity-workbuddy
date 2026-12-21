<p align="center">
  <img src="./docs/assets/logo.svg" width="112" height="112" alt="antigravity-workbuddy logo" />
</p>

<h1 align="center">antigravity-workbuddy</h1>

<p align="center">
  <strong>Antigravity 聊需求、定方案、终审把关<br />WorkBuddy（CodeBuddy Agent）改代码、跑测试、现场自验证<br />一个窗口敲 <code>/workbuddy</code>，与 WorkBuddy 桌面端原位双向同步</strong>
</p>

<p align="center">
  简体中文 | <a href="./docs/README.en.md">English</a>
</p>

<p align="center">
  <a href="https://github.com/zhiyuanxuejava/antigravity-workbuddy/actions/workflows/ci.yml">
    <img src="https://github.com/zhiyuanxuejava/antigravity-workbuddy/actions/workflows/ci.yml/badge.svg" alt="CI" />
  </a>
  <a href="./LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" />
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg" alt="Platforms" />
</p>

> [!NOTE]
> 本项目为独立开源社区作品，与 Google、Antigravity 或腾讯 / WorkBuddy 无官方关联或背书。交互与插件规范参考开源项目 [agy-codex/antigravity-codex](https://github.com/agy-codex/antigravity-codex)，安全边界与更新记录见 [SECURITY.md](./docs/SECURITY.md) 和 [CHANGELOG.md](./docs/CHANGELOG.md)。

---

## 1. 一句话安装

> **前提**：本机已安装 **Google Antigravity**、**WorkBuddy 桌面版**（推荐 `5.13+`）与 **Node.js 22+**（内置 `node:sqlite` 与原生 `fetch`）；Git 可选（用于 worktree 隔离与 Diff 预览）。

> [!TIP]
> **打开 Antigravity，直接发送下面这句话即可自动完成安装：**
> ```text
> 帮我安装一下 GitHub 项目 zhiyuanxuejava/antigravity-workbuddy
> ```
> 安装完成后，在任意对话里输入 **`/workbuddy`** 即可开始使用（详见 [docs/INSTALL_WITH_ANTIGRAVITY.md](./docs/INSTALL_WITH_ANTIGRAVITY.md)）。

<details>
<summary>手动终端安装（Windows / macOS / Linux）与升级/卸载命令</summary>

**Windows（PowerShell 5.1 / `pwsh`）：**
```powershell
git clone https://github.com/zhiyuanxuejava/antigravity-workbuddy.git
cd antigravity-workbuddy
.\install.ps1 -DryRun    # 可选：先预演将改动的路径
.\install.ps1
# 一键体检：
pwsh -NoProfile -File "$HOME\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" doctor
# 随时一键干净卸载：
.\install.ps1 -Uninstall
```

**macOS / Linux：**
```bash
git clone https://github.com/zhiyuanxuejava/antigravity-workbuddy.git
cd antigravity-workbuddy
./install.sh --dry-run   # 可选：先预演将改动的路径
./install.sh
# 一键体检：
bash "$HOME/.gemini/config/plugins/workbuddy-collaborator/skills/workbuddy/scripts/run-workbuddy.sh" doctor
# 随时一键干净卸载：
./install.sh --uninstall
```

> **开发软链模式**：支持 `.\install.ps1 -Symlink` / `./install.sh --symlink`，修改源码脚本与控制台前端即时生效。
>
> **升级与回滚**：进入仓库执行 `git pull --ff-only` 后重新运行安装脚本即可。安装器采用系统临时目录暂存校验后再覆盖 `~/.gemini/config/plugins/workbuddy-collaborator`，**绝不修改** `~/.workbuddy` 下的用户设置与业务源码。各平台兼容性见 [docs/COMPATIBILITY.md](./docs/COMPATIBILITY.md)。

</details>

---

## 2. 首次使用：独立持久化登录（5.13+ 一次登录长期有效）

- **方式 A（推荐）**：触发 `/workbuddy` 打开右侧 **WorkBuddy 控制台**，点击顶部登录提示里的 **「一键获取登录链接」**，在浏览器完成官方授权即可。
- **方式 B**：在聊天框发送 `/workbuddy 登录`，或终端运行 `run-workbuddy.ps1 login`（macOS / Linux 为 `run-workbuddy.sh login`）。

> **为什么既不冲突桌面端、重启也不掉登录？**
> - WorkBuddy 桌面端使用自身密钥加密凭证文件（`workbuddy-desktop.info`），外部进程直接共用会触发 `AtRestEncryption` 冲突。
> - 在 **WorkBuddy 5.13+** 上，插件通过官方 `CODEBUDDY_AUTH_FILE_PATH` 环境变量将网关凭证隔离持久化到 `~/.workbuddy/antigravity-workbuddy/cbhome/auth/workbuddy-gateway.info`：**登录一次即跨网关与机器重启长期有效，且零干扰桌面端登录态**。
> - 旧版 WorkBuddy（`<5.13`）自动平滑回退为 `CODEBUDDY_CREDENTIALS_IN_MEMORY=1`。
> - 同时通过 `cbhome/projects` → `~/.workbuddy/projects` 目录联接（Junction / Symlink）与 `workbuddy.db` 同步，让插件与桌面端实时双向看到同一条会话和完整上下文。

---

## 3. 核心特性与用法

| 场景 | 使用方式 |
| --- | --- |
| 开发新功能 / 跨文件重构 | 输入 `/workbuddy` → 右侧选择项目、会话、模型、思考深度与上下文窗口 → 对齐方案后交由 WorkBuddy 落地并自测 |
| 多对话并行与自动重连 | 对话 A、B 各自持久绑定独立 WorkBuddy 会话；重启、重载、压缩上下文或 A↔B 频繁切换时自动无感重连，未绑定普通对话严格静默隔离 |
| 实时热切模型 / 思考 / 上下文 | 绑定后直接在右侧锁定卡片下拉切换模型、思考深度（`disabled`..`max`/`enabled`）与上下文窗口（`200k`/`300k`/`1M`），实时写入并同步 `workbuddy.db` |
| 原位续聊老会话 | 右侧选定历史会话（默认「原位续聊」），通过 ACP `session/load` 追加写入同一 `.jsonl`；桌面端中途插话也会自动增量感知同步 |
| 分叉新会话试错 | 右侧切换「Fork 分叉新建」，保留原会话不动，导入精选历史（附工作区实时 Git 快照）开启新会话 |
| 传设计稿 / 报错截图 | 附带 `-Image <path>` / `--image <path>`（支持多张 `png/jpg/webp/gif`），经官方 ACP `image` 内容块直传 |
| 只读代码审查 / 原位只读排查 | `review -Base main` / `review -Adversarial` 或 `resume -ReadOnly`（ACP 机械切换 `mode=plan`，放行只读工具并拦截写操作） |
| 隔离分支开发 | `-Worktree` / `--worktree`（独立 Git worktree，非 Git 仓库 fail-closed，绝不降级写主工作区；完成后 `cleanup-worktree` 清理） |
| 仅用 Antigravity 接管 | 右侧选「仅用 Antigravity」，导入历史上下文并由 Antigravity 独立完成，执行器硬拦截退出码 `5` |
| 桌面端同会话写锁冲突 | 默认先尝试 ACP 队列投递（`session/enqueue_followup` / `session/enqueue_message`）；队列不可用时以退出码 `7` 安全中止 |
| 零 Token 后台完成提醒 | `PreInvocation` 钩子自动检测刚结束的后台任务，在下一轮零 Token 注入 1 行完成/中断横幅与真实累计积分 |
| 退出协同 | 点击右侧「退出 `/workbuddy`」或发送 `退出 /workbuddy`（仅退出当前对话，不影响其他并行对话） |

---

## 4. 执行通道与安全设计

- **原生 ACP 协议通道**：统一走官方本地网关 `codebuddy --serve`（仅绑定 `127.0.0.1` + 随机 Bearer 密码）与 `/api/v1/acp` JSON-RPC over SSE。同工作区复用单个常驻网关，每次执行自动热切并校验 `model`、`thought_level`、`context_window` 与 `mode`。
- **机械权限应答与防写保护**：网关实时响应服务端双向 `session/request_permission` 请求——`plan`（`review` / `resume -ReadOnly`）模式仅放行只读工具与只读命令并机械拒绝所有写入；`acceptEdits` 模式放行常规开发/测试命令并机械拦截 `git push`、`git reset --hard`、`git checkout --`。
- **富渲染控制台**：完整解析 WorkBuddy `5.13+` `.jsonl` 事件流，将两条可见回复之间的思考过程、命令、文件改动与工具调用自动聚合为 1 条紧凑可展开执行卡片；支持 GFM 表格、代码块一键复制、LaTeX/MathML 数学公式、文件路径芯片、精准多步累计积分与今日用量统计。
- **防误清理与并发锁**：网关同时注入 `CODEBUDDY_SESSION_HISTORY_CLEANUP=0` 与 `CODEBUDDY_DISABLE_SESSION_HISTORY_CLEANUP=1`；所有 `status.json` 读写统一受 `status.json.write.lock` 排他锁 + 原子替换保护。
- **跨工具共享工作区**：支持 `init-shared` 一键生成 `AGENTS.md` 与 `.agents/state.md`，详见 [docs/SHARED_WORKSPACE.md](./docs/SHARED_WORKSPACE.md)。

---

## 5. 子命令与退出码

```text
run-workbuddy.ps1 / run-workbuddy.sh <模式> [位置参数] [选项]

doctor              环境体检（node / CLI / Junction / 持久化认证态 / 网关 / git）
login               获取官方一次性登录链接并等待授权生效
list-options        输出实时聚合的模型、思考深度、上下文窗口与项目快照
sync-options        把本机模型、上下文窗口与项目快照同步到 SKILL.md 与 rules/AGENTS.md
list-projects       列出本机 WorkBuddy 项目（按最近更新，自动过滤已删/归档）
list-sessions <ws>  列出工作区历史会话（支持 -All / -Unassigned / -Offset / -Limit）
show-session        查看历史会话摘要并同步控制台状态
set-status          写入/更新对话绑定状态（含 -ContextWindow）
execute <ws> ...    执行编码与现场自测（支持 -Prompt / -Image / -Worktree / -Structured / -Schema / -NoQueueOnLock）
review  <ws> ...    只读代码审查（支持 -Base / -Adversarial / -Image）
resume  <ws> ...    原位续聊既有会话（支持 -Session / -Last / -ReadOnly / 自动衔接 *.session_id）
fork    <ws> ...    分叉历史会话开启新会话（支持 -Session / 自动衔接 *.session_id）
init-shared <ws>    幂等生成 AGENTS.md 与 .agents/state.md
cleanup-worktree    清理隔离 worktree（-Force / -DeleteBranch）
cleanup             清理失效网关记录与过期临时运行产物
```

| 退出码 | 含义 |
| --- | --- |
| `0` | 执行成功 |
| `1` | 执行失败（模型或传输报错） |
| `2` | 参数错误 / 附件无效 / 非 Git 仓库 / 脏 worktree 保护 |
| `3` | 目标会话文件不存在 |
| `4` | 网关未登录（`AUTH_REQUIRED`） |
| `5` | 环境不满足或 `antigravity-only` 模式硬拦截 |
| `7` | 桌面端持有同会话写锁且队列不可用（`WRITER_OCCUPIED`） |

---

## 6. 目录结构

```text
antigravity-workbuddy/
├── install.ps1 / install.sh
├── .github/workflows/ci.yml
├── plugin/
│   ├── README.md / plugin.json / hooks.json / assets/logo.svg
│   ├── rules/AGENTS.md
│   ├── sidecars/workbuddy-console/{sidecar.json, server.mjs, index.html}
│   └── skills/workbuddy/
│       ├── SKILL.md
│       ├── resources/{models.json, report.schema.json, *-task.md}
│       └── scripts/{run-workbuddy.ps1, run-workbuddy.sh, wb-gateway.mjs, telemetry-hook.mjs}
├── docs/{README.en.md, INSTALL_WITH_ANTIGRAVITY.md, SHARED_WORKSPACE.md, SECURITY.md, COMPATIBILITY.md, CHANGELOG.md}
└── tests/{check-docs.py, console-smoke.mjs, test-run-workbuddy.ps1, test-run-workbuddy.sh}
```

## 7. 开源协议

本项目基于 [MIT License](./LICENSE) 开源。
