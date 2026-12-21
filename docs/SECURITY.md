# Security Policy

## Security & Sandbox Design

`antigravity-workbuddy` keeps local dual-agent workflows safe by default without weakening WorkBuddy's built-in boundaries:

### 1. Local-Only Transport & Isolated Credentials
- **Loopback Only**: Execution communicates exclusively with the local `codebuddy --serve` gateway (`/api/v1/acp` + SSE) bound to `127.0.0.1`—never listening on external interfaces.
- **Per-Instance Bearer Token**: Every gateway instance generates a random Bearer password stored locally in `~/.workbuddy/antigravity-workbuddy/gateways.json`.
- **No Credential Decryption or Tampering**: The plugin never reads, reverse-engineers, or decrypts WorkBuddy Desktop's encrypted credential file (`workbuddy-desktop.info`). Sign-in always happens in the user's browser on WorkBuddy's official OAuth page.
- **Isolated Persistence (`5.13+`)**: Uses the official `CODEBUDDY_AUTH_FILE_PATH` override to persist gateway credentials at `~/.workbuddy/antigravity-workbuddy/cbhome/auth/workbuddy-gateway.info` without touching Desktop credentials.

### 2. Mechanical Read-Only & Git Safety
- **Bidirectional ACP Permission Guard (`session/request_permission`)**:
  - **Read-only modes (`review`, `resume -ReadOnly`)** switch the session to `mode=plan`, automatically allow strictly read-only tools/commands, and mechanically reject all write tools (`Write`/`Edit`/`MultiEdit`/`NotebookEdit`) and mutating shell commands.
  - **Write modes (`execute`, `resume`, `fork`)** use `permission-mode=acceptEdits` (never `bypassPermissions`), allow standard build/test commands, and mechanically reject destructive Git operations (`git push`, `git reset --hard`, `git checkout --`).
- **Fail-Closed Isolation**:
  - `-Worktree` / `--worktree` refuses to run (exit `2`) outside a Git repository and never silently falls back to the main working tree.
  - `cleanup-worktree` refuses to remove dirty worktrees unless `-Force` / `--force` is explicitly provided.
  - `-Image` / `--image` and `-Schema` / `--schema` fail closed (exit `2`) when files are missing, oversized (>15 MB), or unsupported.
- For OS-level filesystem write isolation during audits, combine `review` with `-Worktree` and discard with `cleanup-worktree` afterward.

### 3. Concurrency & Session Protection
- **Desktop Write-Lock Respect**: Before mutating a shared session, the gateway checks active writer locks. On conflict it first tries official ACP queue delivery (`session/enqueue_followup` / `session/enqueue_message`, opt-out via `-NoQueueOnLock`), and fails closed with exit code `7` if queueing is unavailable—never force-killing WorkBuddy Desktop.
- **Exclusive State Locking**: All `status.json` updates across PowerShell, Bash, and Node share `status.json.write.lock` with atomic temp-file replacement.
- **History Cleanup Protection**: Gateways set both `CODEBUDDY_SESSION_HISTORY_CLEANUP=0` and `CODEBUDDY_DISABLE_SESSION_HISTORY_CLEANUP=1` so background history expiry cannot delete active `.jsonl` files.

### 4. Least Privilege & Zero External Telemetry
- The sidecar backend refuses to start outside Antigravity's sidecar SDK environment unless `WORKBUDDY_CONSOLE_STANDALONE=1` is explicitly set for local debugging.
- Runtime logs and artifacts stay strictly under `~/.workbuddy/antigravity-workbuddy/` with automatic cleanup and `telemetry.jsonl` rotation at 128 KB; no prompts, code, or usage telemetry are sent to any third-party service by this plugin.
- Runtime files may contain snippets of local code or command output—never commit `~/.workbuddy/` to public repositories.

## Reporting a Vulnerability

If you discover a security issue (such as shell injection, path traversal, credential exposure, or unintended file modification), please open a private security advisory or report it via GitHub Issues without posting sensitive exploit details publicly.
