# Shared Workspace & Cross-Tool Sync Guide

> Use the **same local project** seamlessly across **WorkBuddy Desktop**, **Standalone Antigravity**, and **Antigravity `/workbuddy`**, with live two-way session visibility and explicit project handoff state.

---

## Architecture Overview

```text
                    ┌──────────────────────────────┐
                    │   Same Local Git Workspace   │
                    │  Source / AGENTS.md /        │
                    │  .agents/state.md (hot state)│
                    └────┬───────────┬──────────┬──┘
                         │           │          │
            ┌────────────▼─┐   ┌─────▼──┐  ┌────▼──────────────┐
            │  WorkBuddy   │   │  Solo  │  │ Antigravity       │
            │  Desktop App │   │  AGY   │  │ /workbuddy Plugin │
            └───────┬──────┘   └────────┘  └───┬───────────────┘
                    │                          │
                    └───────────┬──────────────┘
                                ▼
              ~/.workbuddy/projects/<slug>/<sid>.jsonl
              (shared via cbhome/projects junction/symlink)
```

---

## 1. One-Command Shared Workspace Bootstrap (`init-shared`)

Initialize any existing repository idempotently—existing `AGENTS.md` and `.agents/state.md` files are never overwritten:

**Windows (PowerShell):**
```powershell
pwsh -NoProfile -File "$HOME\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" init-shared C:\path\to\project
```

**macOS / Linux:**
```bash
bash "$HOME/.gemini/config/plugins/workbuddy-collaborator/skills/workbuddy/scripts/run-workbuddy.sh" init-shared /path/to/project
```

- **`AGENTS.md`**: Project conventions, build/test commands, and scope boundaries shared across tools.
- **`.agents/state.md`**: Compact hot-state handoff note recording the current goal, recent edits, and next steps.

---

## 2. Continuing or Forking Existing WorkBuddy Sessions

```powershell
# List recent active sessions for a workspace (automatically excludes deleted/archived rows)
pwsh -NoProfile -File "$HOME\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" list-sessions C:\path\to\project -Limit 10

# Continue in-place inside an existing WorkBuddy session (visible in WorkBuddy Desktop)
pwsh -NoProfile -File "$HOME\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" resume C:\path\to\project -Session <session_id> -Prompt "Run the test suite and report failures"

# Read-only in-place check inside an existing session (mechanically enforces ACP mode=plan)
pwsh -NoProfile -File "$HOME\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" resume C:\path\to\project -Session <session_id> -ReadOnly -Prompt "Inspect the module without editing any files"

# Non-destructively fork an existing session into a brand-new session
pwsh -NoProfile -File "$HOME\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" fork C:\path\to\project -Session <session_id> -Prompt "Try an alternative implementation"
```

---

## 3. Multi-Conversation Isolation

Each Antigravity conversation binds independently under `conv-<conversationId>` inside `~/.workbuddy/antigravity-workbuddy/status.json`:

- Conversation A and Conversation B can target different projects or different WorkBuddy sessions simultaneously.
- Switching tabs, reloading the window, or compacting context automatically reconnects each conversation to its own bound session.
- Unbound conversations remain completely unaffected and receive zero injected context.
- Running `退出 /workbuddy` (or clicking Exit in the sidecar) clears only the active conversation's binding without disturbing parallel conversations.
