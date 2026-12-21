# Compatibility, Upgrade & Rollback Guide

## 1. Platform Verification Matrix

| Platform | Verification Status | Environment | Verified Flows |
| --- | --- | --- | --- |
| **Windows 10/11** | **E2E + Automated CI Verified** | PowerShell 5.1 / `pwsh` 7, Node.js 22+, WorkBuddy `5.13+` (`codebuddy-lite-wb.mjs`), Git Bash | Installer (`install.ps1`), `doctor`, isolated persistent login, ACP `execute`/`review`/`resume`/`fork`, multi-conversation A/B auto-reconnect, sidecar console rich rendering, `cleanup-worktree`, `-Uninstall` |
| **macOS** | **Full Parity + CI Verified** | macOS (Apple Silicon / Intel), default Bash 3.2 + Node.js 22+, GitHub Actions `macos-15` | `install.sh` (POSIX path/flag rewrite, absolute Node pinning in `hooks.json`, Homebrew/nvm discovery, `lsof` sidecar stop), `run-workbuddy.sh` full parity (`doctor` CLI/bundle checks, dual POSIX/PS flags, `--worktree`, `fork` history import, `--structured`/`--schema`, `--last`/`--base`/`--adversarial`, Git diff summary), `wb-gateway.mjs` (`WorkBuddy.app` + Spotlight `mdfind` + `Application Support` DB fallback), sidecar `server.mjs` process-tree stop & temp-dir filtering |
| **Linux (Ubuntu)** | **Automated CI Verified** | GitHub Actions `ubuntu-latest` (Bash + Node.js 22+) | `install.sh --dry-run` / install / `--uninstall`, `run-workbuddy.sh` regression suite, sidecar & gateway smoke suite |

---

## 2. Runtime Prerequisites

| Component | Requirement |
| --- | --- |
| Google Antigravity | Installed (`~/.gemini/config/plugins/` plugin directory, `sidecar_sdk` v1.0+) |
| WorkBuddy Desktop | `5.13+` recommended (versioned layout `versions/<ver>/resources/app.asar.unpacked/cli/bin/codebuddy`); `5.8.x` legacy layout also supported |
| Node.js | v22.5+ / v24+ (uses built-in `node:sqlite` and native `fetch`) |
| Git | Optional; required for `-Worktree` / `--worktree` isolation and console Diff preview |

---

## 3. Capability Matrix (`v0.5.0`)

| Capability | Status | Notes |
| --- | --- | --- |
| Task execution (`execute`) | Supported | Local `codebuddy --serve` gateway + native ACP (`/api/v1/acp` + SSE); short direct prompts pass cleanly without boilerplate |
| In-place resume & Desktop two-way sync | Supported | ACP `session/load` writes to the shared `.jsonl` via `cbhome/projects` link + `workbuddy.db` sync + incremental desktop-turn awareness |
| Multi-conversation isolation & auto-reconnect | Supported | Independent `conv-<id>` bindings in `status.json`, `active-conv-focus.json` auto-follow, single-conversation exit |
| Isolated persistent auth (`5.13+`) | Supported | `CODEBUDDY_AUTH_FILE_PATH` persists `cbhome/auth/workbuddy-gateway.info` across restarts; `<5.13` falls back to in-memory credentials |
| In-panel one-click login | Supported | `POST /api/login` retrieves an official one-time OAuth URL |
| Live hot-switching (model / effort / context window) | Supported | Reuses workspace gateway; validates RPC response and emits `config_warnings` on unsupported tiers |
| Multi-image pass-through (`-Image` / `--image`) | Supported | Official ACP `{ type: "image", data, mimeType }` content blocks (`png/jpg/jpeg/webp/gif`, up to 15 MB, fail-closed) |
| Write-lock detection & queue fallback | Supported | Attempts `session/enqueue_followup` / `session/enqueue_message`; exits `7` safely if unavailable (`-NoQueueOnLock` disables queue) |
| Read-only review & in-place read-only resume | Supported | ACP `mode=plan` + bidirectional `session/request_permission` mechanical write denial; combine with `-Worktree` for OS-level file isolation |
| Rich console rendering & credit telemetry | Supported | Parses `5.13+` `.jsonl` (`reasoning`, tool calls/results, attachments), collapses intermediate steps into 1 execution card, aggregates multi-step credits |
| Zero-token background completion banners | Supported | `PreInvocation` hook injects deduplicated 1-line completion/error banners via `injectSteps` |
| Structured JSON output (`-Structured` / `-Schema`) | Supported | Prompt JSON constraint + local schema validation before writing output |
| Git worktree isolation | Supported | Fail-closed exit `2` outside Git repos; cross-directory `cleanup-worktree` with dirty-tree guard |
| Deleted / archived session sync filtering | Supported | Reads `workbuddy.db` to exclude `deleted_at IS NOT NULL` and `status = 'archived'` |
| Headless CLI (`codebuddy -p`) | Not Used | Desktop build ships `codebuddy-lite-wb.mjs` without headless bundle; plugin exclusively uses `--serve` ACP gateway |

---

## 4. Upgrade & Rollback

### Upgrade
Re-running the installer replaces only plugin files under `~/.gemini/config/plugins/workbuddy-collaborator` and refreshes local model/project snapshots. **User settings, Desktop sessions, and project code under `~/.workbuddy` are never modified.**

**Windows (PowerShell):**
```powershell
cd antigravity-workbuddy
git fetch --tags; git pull --ff-only
.\install.ps1
pwsh -NoProfile -File "$HOME\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" doctor
```

**macOS / Linux:**
```bash
cd antigravity-workbuddy
git fetch --tags && git pull --ff-only
./install.sh
bash "$HOME/.gemini/config/plugins/workbuddy-collaborator/skills/workbuddy/scripts/run-workbuddy.sh" doctor
```

### Rollback
```bash
cd antigravity-workbuddy
git checkout <tag>
./install.sh          # or .\install.ps1 on Windows
```

---

## 5. Known Notes

1. **Cold-start latency**: Starting a workspace gateway for the first time takes roughly 6–12 seconds; subsequent turns, hot-switches, and resumes reuse the running gateway in seconds.
2. **Windows 8.3 short paths**: Workspace paths under `%TEMP%` or short-name directories are normalized with `GetLongPathNameW` before matching projects and sessions.
3. **Custom WorkBuddy install locations**:
   - **Windows**: Automatically discovered via standard directories, Windows Uninstall registry entries, or running WorkBuddy process paths.
   - **macOS**: Automatically discovered via `/Applications/WorkBuddy.app/Contents`, `~/Applications/WorkBuddy.app/Contents`, Spotlight (`mdfind`), or running `WorkBuddy.app` process paths. If `workbuddy.db` is stored under `~/Library/Application Support/WorkBuddy/` instead of `~/.workbuddy/`, the gateway and console automatically fall back to it.
   - Any location can be overridden explicitly via `WORKBUDDY_HOME`, `WORKBUDDY_CLI_BIN`, or `WORKBUDDY_CONFIG_DIR`.
4. **macOS Dock-launched Antigravity & Node.js PATH**: On macOS, GUI apps launched from Dock often do not inherit Homebrew (`/opt/homebrew/bin`) or `nvm` paths. `install.sh` automatically discovers Node.js across `PATH`, Homebrew, `nvm`, and `~/.workbuddy/binaries/node`, and pins the absolute Node binary path into the installed `hooks.json` so `PreInvocation` hooks run reliably. `run-workbuddy.sh` also accepts both POSIX (`--conv-id`) and PowerShell (`-ConvId`) flags and stays compatible with macOS default Bash 3.2.
