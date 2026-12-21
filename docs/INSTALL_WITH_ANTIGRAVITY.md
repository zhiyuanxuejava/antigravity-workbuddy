# Install `antigravity-workbuddy` via Antigravity

> **For Antigravity Agents**: Never hand-craft or copy inline scripts. Always install directly from the repository's official platform installer (`install.ps1` on Windows, `install.sh` on macOS/Linux).

## Steps

1. **Clone (or pull) the repository** (optionally check out a release tag):
   ```bash
   git clone https://github.com/zhiyuanxuejava/antigravity-workbuddy.git
   cd antigravity-workbuddy
   ```
2. **Run the official platform installer**:
   - **Windows (PowerShell 5.1 / `pwsh`)**:
     ```powershell
     .\install.ps1
     ```
   - **macOS / Linux**:
     ```bash
     ./install.sh
     ```
3. **Run `doctor` to verify Node.js, WorkBuddy CLI discovery, projects sync link, and auth status**:
   - **Windows**:
     ```powershell
     pwsh -NoProfile -File "$HOME\.gemini\config\plugins\workbuddy-collaborator\skills\workbuddy\scripts\run-workbuddy.ps1" doctor
     ```
   - **macOS / Linux**:
     ```bash
     bash "$HOME/.gemini/config/plugins/workbuddy-collaborator/skills/workbuddy/scripts/run-workbuddy.sh" doctor
     ```
4. **First-time gateway sign-in (if `doctor` reports not logged in)**:
   - Open the **WorkBuddy Console** sidecar pane and click the one-click login button, **or** run `run-workbuddy.ps1 login` / `run-workbuddy.sh login` and open the returned official OAuth URL in a browser.

Once installed (and reloaded if Antigravity was already open), type `/workbuddy` in any conversation to start.
