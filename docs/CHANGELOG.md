# Changelog

All notable changes to `antigravity-workbuddy` are documented in this file.

## [0.5.0] - 2026-12-21

### Added
- **Multi-Conversation Persistent Isolation & Auto-Reconnect**:
  - `telemetry-hook.mjs` tracks the active conversation in `active-conv-focus.json` and injects a 1-line zero-token reconnect reminder (`[WorkBuddy 协同自动重连 · conv-...]`) for bound conversations across restarts, reloads, context compaction, and tab switches, while keeping unbound conversations strictly silent (`{}`).
  - `server.mjs` auto-reconnects to the focused bound conversation when the host omits `conv`, exposes `boundConversations`, prioritizes the focused `conv-*` key on `/api/bind`, enforces single-conversation exit in `/api/exit`, and retains up to 64 entries in `status.json` prioritizing active `conv-*` bindings.
  - `index.html` adds a compact bound-conversation switcher bar at the top of the console and preserves active views when the host emits transient empty workspace lists.
- **In-Place Read-Only Resume (`-ReadOnly` / `--read-only`)**: Allows read-only audits inside an existing bound session with ACP `mode=plan` mechanical write protection enabled.
- **Dynamic Windows Installation Discovery**: Removes hardcoded custom installation paths in favor of standard directories, Windows Uninstall registry lookup, and running-process fallback.

### Fixed
- **Stale Session Title Carryover**: Starting a new session via `execute` or `fork` no longer inherits the previous session's `session_title`; `sync-db` derives and writes the real title from the new `.jsonl`.
- **Multi-Step Credit Aggregation**: `wb-gateway.mjs` tracks the maximum `requestCredits` and unique `messageId` totals so final single-step `usage_update` events never overwrite cumulative multi-step turn credits.
- **Compact Execution Process Card**: Consecutive intermediate `reasoning`, `command`, `file`, and `tool` items between visible replies now collapse into a single expandable execution-process card.
- **Clean Short Prompt Pass-Through**: Short single-line `-Prompt` requests on `execute` (without `-InputFile`, `-Worktree`, or `-Structured`) are forwarded directly without wrapping workflow boilerplate.

## [0.4.0] - 2026-12-21

### Added
- **Isolated Persistent Gateway Auth (WorkBuddy 5.13+)**: Uses the official `CODEBUDDY_AUTH_FILE_PATH` override to persist gateway credentials at `cbhome/auth/workbuddy-gateway.info` across restarts without touching WorkBuddy Desktop's encrypted credentials; older versions fall back cleanly to `CODEBUDDY_CREDENTIALS_IN_MEMORY=1`.
- **In-Panel One-Click OAuth Login (`POST /api/login`)**: Obtain and open the official one-time login link directly inside the sidecar console.
- **Zero-Token Background Completion Banners**: `telemetry-hook.mjs` injects deduplicated 1-line completion/interruption banners (with accumulated credit) via `injectSteps` when a background run finishes within 300s, and auto-rotates `telemetry.jsonl` at 128 KB.
- **ACP Bidirectional Permission Responder (`session/request_permission`)**: Mechanically enforces read-only rules in `plan` mode and blocks destructive Git operations (`git push`, `git reset --hard`, `git checkout --`) in `acceptEdits` mode.
- **ACP Multi-Image Pass-Through (`-Image` / `--image`)**: Sends one or more `png/jpg/jpeg/webp/gif` files (up to 15 MB each, fail-closed exit code `2`) as official ACP `{ type: "image", data, mimeType }` content blocks.
- **Write-Lock Automatic Queue Fallback**: Attempts `session/enqueue_followup` / `session/enqueue_message` when WorkBuddy Desktop holds an active session writer lock (`-NoQueueOnLock` to disable; safe exit code `7` when unavailable).
- **Companion Session Tracking (`*.session_id`)**: Automatically writes `<OutputFile>.session_id` for seamless `resume`/`fork` chaining.
- **Full Cross-Platform Support**: Added `install.sh`, `run-workbuddy.sh` (full 15-subcommand parity), and `tests/test-run-workbuddy.sh`.
- **Rich Console Rendering & Dynamic Model Catalog**: Full Markdown rendering (GFM tables, copyable code blocks, LaTeX/MathML, clickable path chips), complete WorkBuddy `5.13+` `.jsonl` parsing (`reasoning`, paired `function_call`/`function_call_result`, attachments, multi-step credit totals), live Git context injection on `/api/bind`, and merged dynamic model discovery.

### Fixed
- **Windows Detached Gateway Handle Inheritance**: Uses Win32 detached process creation (`Win32_Process.Create`) so persistent `codebuddy --serve` daemons never inherit parent stdout/stderr pipes and block callers waiting for EOF.
- **Strict Multi-Conversation Isolation**: Unified `status.json.write.lock` across PS1/SH/Node, removed stale `last-conv.json` fallback hijacking, enforced 120s TTL on `/api/send-chat`, and grouped `run-*` entries under their parent `conv-*`.
- **Truthful Auth Detection**: Stopped treating `local_storage/*.info` cache files as valid gateway credentials.
- **Cross-Directory `cleanup-worktree`**: Resolves the main repository via `--git-common-dir` and actual branch name before removing a worktree.
- **Self-Healing `projects` Sync Link & Cleanup Safeguards**: Added `ensure-junction` and `cleanup` subcommands plus dual history-cleanup opt-out variables (`CODEBUDDY_SESSION_HISTORY_CLEANUP=0` and `CODEBUDDY_DISABLE_SESSION_HISTORY_CLEANUP=1`).

## [0.3.0] - 2026-12-15

### Added
- **Native ACP Protocol & Two-Way Sync**: Migrated execution to `/api/v1/acp` over SSE with in-place `session/load`, automatic `workbuddy.db` synchronization, and incremental detection of turns entered in WorkBuddy Desktop (`external-desktop-sync`).
- **Live Usage Telemetry & Inline Hot-Switching**: Added daily/per-turn credit tracking, context occupancy bar, cache hit rate, and inline model/effort/context-window dropdowns inside the sidecar card.
- **Deleted/Archived Session Filtering**: Automatically excludes soft-deleted (`deleted_at IS NOT NULL`) and archived (`status = 'archived'`) sessions from `/api/options`, `/api/sessions`, and `excluded-sessions`.

## [0.2.0] - 2026-12-15

### Added
- **Sidecar Console Overhaul**: Added quick configuration drawer (`cfgDrawer`) with collapsible project/session tree, custom workspace input, custom model ID input, full thinking-effort tiers, `antigravity-only` mode, inline session rename, and on-demand file-level Git Diff preview (`/api/diff`).

### Fixed
- Prevented status polling from force-closing an open configuration drawer.
- Enforced per-conversation and workspace scoping in `/api/status`.
- Injected `CODEBUDDY_FORCE_LITE_WB_BUNDLE=1` and `--auth password` for reliable local gateway startup.
- Removed synchronous `git diff HEAD` calls from `/api/status` polling.

## [0.1.0] - 2026-12-11

### Added
- Initial release with core `/workbuddy` runner, local gateway bridge, sidecar console, and installer.
