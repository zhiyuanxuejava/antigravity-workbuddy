<p align="center">
  <img src="./assets/logo.svg" width="112" height="112" alt="antigravity-workbuddy logo" />
</p>

<h1 align="center">antigravity-workbuddy</h1>

<p align="center">
  <strong>Antigravity plans in plain language &amp; performs independent final review<br />WorkBuddy (CodeBuddy Agent) writes code, runs tests &amp; self-verifies<br />Type <code>/workbuddy</code> in one window with live two-way sync to WorkBuddy Desktop</strong>
</p>

<p align="center">
  <a href="../README.md">简体中文</a> | English
</p>

<p align="center">
  <a href="https://github.com/zhiyuanxuejava/antigravity-workbuddy/actions/workflows/ci.yml">
    <img src="https://github.com/zhiyuanxuejava/antigravity-workbuddy/actions/workflows/ci.yml/badge.svg" alt="CI" />
  </a>
  <a href="../LICENSE">
    <img src="https://img.shields.io/badge/License-MIT-blue.svg" alt="MIT License" />
  </a>
  <img src="https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-lightgrey.svg" alt="Platforms" />
</p>

> [!NOTE]
> Independent community project. Not affiliated with or endorsed by Google, Antigravity, or Tencent / WorkBuddy. Plugin architecture and UX conventions are inspired by [agy-codex/antigravity-codex](https://github.com/agy-codex/antigravity-codex). See [SECURITY.md](./SECURITY.md) and [CHANGELOG.md](./CHANGELOG.md).

---

## 1. One-Sentence Install

> **Prerequisites**: **Google Antigravity**, **WorkBuddy Desktop** (`5.13+` recommended), and **Node.js 22+** (built-in `node:sqlite` and native `fetch`). Git is optional (required for worktree isolation and Diff preview).

> [!TIP]
> **Open Antigravity and paste this one sentence to install automatically:**
> ```text
> Install GitHub repo zhiyuanxuejava/antigravity-workbuddy for me.
> ```
> Then type **`/workbuddy`** in any conversation to begin (see [INSTALL_WITH_ANTIGRAVITY.md](./INSTALL_WITH_ANTIGRAVITY.md)).

<details>
<summary>Manual terminal install (Windows / macOS / Linux), upgrade &amp; uninstall</summary>

**Windows (PowerShell 5.1 / `pwsh`):**
```powershell
git clone https://github.com/zhiyuanxuejava/antigravity-workbuddy.git
cd antigravity-workbuddy
.\install.ps1 -DryRun
.\install.ps1
pwsh -NoProfile -File "$HOME\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" doctor
# Clean uninstall anytime:
.\install.ps1 -Uninstall
```

**macOS / Linux:**
```bash
git clone https://github.com/zhiyuanxuejava/antigravity-workbuddy.git
cd antigravity-workbuddy
./install.sh --dry-run
./install.sh
bash "$HOME/.gemini/config/plugins/workbuddy-collaborator/skills/workbuddy/scripts/run-workbuddy.sh" doctor
# Clean uninstall anytime:
./install.sh --uninstall
```

> **Upgrade & Rollback**: Run `git pull --ff-only` and re-run the platform installer. The installer stages in system temp before deploying to `~/.gemini/config/plugins/workbuddy-collaborator` and never modifies user settings or code under `~/.workbuddy`. See [COMPATIBILITY.md](./COMPATIBILITY.md).

</details>

---

## 2. First-Time Isolated Persistent Login (5.13+)

- **Option A (Recommended)**: Type `/workbuddy`, open the **WorkBuddy Console** sidecar pane, click the one-click login button, and authorize in your browser.
- **Option B**: Send `/workbuddy 登录` in chat or run `run-workbuddy.ps1 login` (`run-workbuddy.sh login` on macOS/Linux).

On **WorkBuddy 5.13+**, the gateway stores credentials via the official `CODEBUDDY_AUTH_FILE_PATH` override at `~/.workbuddy/antigravity-workbuddy/cbhome/auth/workbuddy-gateway.info`. You sign in once, stay signed in across gateway and OS restarts, and never disturb WorkBuddy Desktop's encrypted credentials. Older versions (`<5.13`) fall back automatically to `CODEBUDDY_CREDENTIALS_IN_MEMORY=1`.

---

## 3. Highlights

- **Per-Conversation Isolation & Auto-Reconnect**: Parallel Antigravity conversations A and B stay bound to their own WorkBuddy sessions across reloads, context compaction, and tab switches, while unbound conversations stay completely silent (`{}`).
- **Live Two-Way Desktop Sync**: Shares `~/.workbuddy/projects` via directory junction/symlink, appends in-place via ACP `session/load`, updates `workbuddy.db`, and incrementally detects turns sent directly from WorkBuddy Desktop.
- **Live Hot-Switching**: Switch model, thinking effort (`disabled`..`max` / `enabled`), and context window (`200k`/`300k`/`1M`) directly inside the sidecar card without restarting the workspace gateway.
- **Mechanical Read-Only & Git Safety**: Responds to bidirectional ACP `session/request_permission` prompts—allowing read-only tools/commands and rejecting writes in `plan` mode (`review` and `resume -ReadOnly`), while blocking `git push`, `git reset --hard`, and `git checkout --` in `acceptEdits` mode.
- **Rich Console Feed & Accurate Credits**: Collapses consecutive reasoning, command, file, and tool events between visible replies into a single compact execution card; supports GFM tables, copyable code fences, LaTeX/MathML, file path chips, and multi-step accumulated credit tracking.
- **Multi-Image Pass-Through & Worktree Isolation**: Supports `-Image` / `--image` (official ACP `image` content blocks), `-Worktree` / `--worktree` (fail-closed outside Git repos), `-Structured` / `-Schema`, `*.session_id` tracking, and write-lock queue fallback.

---

## 4. Documentation

- [Installation via Antigravity](./INSTALL_WITH_ANTIGRAVITY.md)
- [Shared Workspace Guide](./SHARED_WORKSPACE.md)
- [Security & Sandbox Boundaries](./SECURITY.md)
- [Platform Compatibility & Upgrade Guide](./COMPATIBILITY.md)
- [Changelog](./CHANGELOG.md)

## 5. License

[MIT License](../LICENSE)
