<h1><img src="docs/images/workdaddy-app-icon-rounded.svg" alt="" width="40" height="40" align="absmiddle">  WorkDaddy</h1>

**Language:** [简体中文](README.md) · [English](README_en.md) · [日本語](README_ja.md)

> **WorkDaddy is a desktop enhancement assistant for WorkBuddy (mainland China edition, Windows): separate account backups with one-click switching, session migration, model management, themes, automation tasks, and personalization plus long-term memory sync from a fixed primary account. Accounts and configuration stay on your computer.**
> Local loopback CDP injection · the official installation is never modified.

WorkDaddy connects to the running [WorkBuddy](https://www.workbuddy.cn/) desktop client (mainland edition, profile `workbuddy-cn`, Windows 10/11) through **Chrome DevTools Protocol (CDP)**, injects a local panel, and serves a local HTTP API. It never modifies the official installation, binary, or signature.

![License](https://img.shields.io/badge/license-AGPL--3.0-blueviolet)
![Platform](https://img.shields.io/badge/platform-Windows%2010%2F11-lightgrey)
![Node](https://img.shields.io/badge/node-%E2%89%A522.13-green)

> [!NOTE]
> **Project origin**: WorkDaddy was originally created by [babygoton/WorkDaddy](https://github.com/babygoton/WorkDaddy) and later continued by the community repository [Ghost64847/WorkDaddy](https://github.com/Ghost64847/WorkDaddy). This repository is an independent maintenance fork (currently 1.6.7), licensed under AGPL-3.0-or-later.

> [!IMPORTANT]
> **Maintenance scope**: This repository develops and maintains only **WorkDaddy (WorkBuddy mainland edition, `workbuddy-cn`, Windows)** and does not develop or publish other products. The runtime environment is Windows 10/11 with WorkBuddy mainland edition.

---

## Current version (1.6.7)

- **Local model API (model gateway):** the Models page now includes a **Local model API** card and dialog where you can enable the gateway and copy its local base URLs and API key. It serves OpenAI-compatible `/v1/chat/completions`, Anthropic-compatible `/v1/messages`, OpenAI Responses `/v1/responses`, and `/v1/models` on `127.0.0.1` for clients such as Claude Code, Codex, CC Switch, and DeepSeek Harness. Requests are forwarded to the official WorkBuddy cloud API with the current WorkDaddy account's login state and credits, so authentication, rate limits, billing, and risk checks remain on the official side. The default model is `deepseek-v4.1-flash`; Claude/Codex model names are mapped to it automatically. After switching accounts, new requests follow the new account without changing the key. The gateway is local-only and never logs prompts or keys. Client-side reasoning effort (OpenAI `reasoning_effort`, Codex `reasoning.effort`, Claude Code `thinking.budget_tokens`) is mapped to the upstream `reasoning_effort` (low / high / max); when absent or set to none, the request is sent without thinking enabled. The gateway dialog shows the current account's remaining credits and today's usage, labels the actual upstream model and free-tier requests, and refreshes the current account's credits and daily usage in the background after requests complete.
- **Per-account free-model quota tooltip:** hovering over (or clicking to pin / keyboard-focusing) the whole "Free for a limited time" strip on the Accounts page shows all limited-time free models times all accounts in one popup (one section per model listing every account, such as "100% left · resets in about 22 h", "0% left · temporarily used up", or "using credits"; exhausted, expired, or failed entries stay listed and are never hidden), queried with each account's own login state from the official quota endpoint; it closes on mouse leave or Escape.
- **Personalization sync (fixed primary account):** in **Account settings → Sync personalization**, every account shares the primary account's personalization files and long-term memory profile (User Memory Profile, `~/.workbuddy/memory/<uid>_memory.md`). Only edits on the primary account sync; when switching accounts, changing the primary account, or saving settings, other accounts are overwritten with the primary account's content and backed up automatically.
- **Primary account always selectable, shown, and replaceable:** the **Primary account (personalization source)** selector is always visible and shows the current primary account. Picking a primary account while in independent mode automatically switches to shared mode. If the primary account's profile is unavailable, sync falls back to the shared baseline copy without blocking the switch.
- **Long-term memory profile sync:** the target account's `uid` is rewritten inside `RAW_JSON`, while the primary account's own file is left untouched. Backups are stored in `%APPDATA%\WorkDaddy\persona\backups\<uid>-memory\`; the shared baseline snapshot is `persona\shared-memory.md`.
- **Fixes and compatibility:** accounts that completed personalization are no longer misreported as "not set" (compatible with new clients that keep `BOOTSTRAP.md` and no longer write `onboardingCompletedAt`); the current conversation's consumed credits now update in real time; versioned main binary detection for WorkBuddy 5.12+/5.13+ is supported.
- **WorkBuddy 5.14.2+ compatibility:** official 5.14.2 strips `--remote-debugging-port` and other debug switches at startup. WorkDaddy now launches that build in its development-debug environment so CDP injection remains available, and mirrors the development auth file (`workbuddy-desktop-dev.info`) with the regular login file so backup, account switching, and logout keep working.
- **Auto session sync duration estimate:** automatic sync after account switching estimates the total duration up front from the planned sessions' byte size, showing it in the Sessions page progress card and the bottom-right sync notice; later runs calibrate the estimate with measured transfer throughput and show "Calculating remaining time" until a size estimate is available.
- **Free limited-time models strip:** a banner at the top of the account list reads WorkBuddy's local product-config cache and lists the display names of models that are currently free for a limited time (for example Hy4.1 flash, GLM-5.3-Flash). After each model it shows the current account's remaining free quota and the countdown to its reset (such as "85% left · resets in about 2 h", "temporarily used up" when exhausted, or "using credits"), queried with the current account's credentials from the official quota-progress endpoint; it hides automatically when none are active.
- **Pre-switch check:** clicking switch opens a summary dialog for the target account first — credential expiry, cached credits, model limits, current free-model quotas, session sync scope, and personalization mode — and switches only after confirmation.
- **Account group tags:** the account settings fixed-order list accepts a group tag (up to 24 characters) per account, shown as a badge on the account card; saving it empty clears the tag.
- **Full migration export:** the export dialog offers "Include personalization and local settings (full migration)". The encrypted file then also carries account notes/groups/sort order, shared personalization files and memory baseline, per-account long-term memory profiles, and local preferences such as theme, mask, sleep mode, and background blur; importing restores them automatically.

---

## What it does

- **Fast account switching:** each account keeps a separate backup, so you can switch without scanning a QR code every time.
- **Add an account without quitting:** **Add account** supports OAuth authorization in your browser while WorkBuddy stays open. The new account joins the list automatically. A traditional soft logout flow to the login page is also available.
- **Encrypted account import/export:** export all account backups and import them on another computer in one click.
- **Growth and activity:** view growth-task progress, daily check-in and activity status, consecutive active days, and Buddy unlock and travel status.
- **Token and credit usage:** view daily token and credit consumption, filter by account, and see usage rankings by model and account.
- **Credit-aware account suggestions:** when the current account runs low on credits, WorkDaddy suggests another usable account.
- **Model rate limits and reset estimates:** when a rate limit is detected, the Accounts page shows the affected model and its estimated reset time.
- **Per-account automatic keep-alive:** the built-in task does not auto-run by default. After you turn on its Auto-run switch in the task list, it checks each account's activity every day at 09:00 (a missed run is caught up when the client loads or the panel opens), switches only to inactive accounts and sends one message. It picks the first free model in the menu, collects those sessions into the sidebar's "Daily check-in" group, then restores the starting account.
- **Automation tasks:** discover and import tasks from public GitHub / Gitee repositories, or describe what you need and let WorkBuddy create a task. Supports editing, manual/event/scheduled triggers, run logs, stopping tasks, and JSON / ZIP export.
- **Quiet approval mode:** automatically handles zero-decision permission prompts while you are away.
- **Stash prompts:** send drafts to the pending send queue from the composer with images, files, and quotes preserved for later.
- **Themes:** Manage theme offers Follow system, Light, Dark, Eye-care green, Cyber purple, and Frosted glass. "Follow system" tracks the operating system's dark/light mode automatically. Frosted glass supports preset wallpapers, custom image wallpapers, and video wallpapers (MP4 / WebM, muted loop, paused while in background). Turning management off restores the client's native theme.
- **Session migration:** copy sessions between accounts automatically or manually and continue working across accounts.
- **Session branching:** once enabled under Enhance, any reply can start a new conversation that copies the chat up to that reply while the original conversation stays untouched.
- **Model switching:** manage multiple configurations with the same model name, which WorkBuddy otherwise does not support.
- **Sleep control:** prevent sleep while tasks are running, then allow normal sleep after tasks finish.
- **Auto-continue:** automatically continue tasks interrupted by network fluctuations, timeouts, or similar failures.
- **Quick phrases:** save common prompts in the panel and send them from the composer toolbar.
- **Personalization sync (fixed primary account):** all accounts share the same personalization settings and long-term memory profile from the primary account; only edits on the primary account sync, and other accounts' edits are not used as a source and are overwritten (with automatic backups) on sync.

---

## Preview

<img src="docs/images/accounts-light.jpg" width="600">
<img src="docs/images/accounts-dark.jpg" width="600">

<img src="docs/images/grow-plan.png" width="700">

![Usage statistics](docs/images/usage.png)

![Panel preview](docs/images/pannel-enhance.png)
![Panel preview](docs/images/pannel-robot.png)
![Panel preview](docs/images/pannel-theme.png)

---

## Installation (Windows)

Install and sign in to WorkBuddy mainland edition first, then download WorkDaddy:

1. Download `WorkDaddy-Setup-x.y.z.exe` from [Releases](../../releases).
2. Run the installer and follow the wizard. It installs per user into `%LOCALAPPDATA%\Programs\WorkDaddy` and does not require administrator privileges.
3. Launch **WorkDaddy** from the desktop shortcut. When the robot button appears in the lower-right corner, you are ready to go.

> The installer is not code-signed, so Windows SmartScreen may show "Unknown publisher". Choose **More info → Run anyway**. Account backups and runtime data live in `%APPDATA%\WorkDaddy` and are kept across upgrades.

### Windows portable ZIP

Use `WorkDaddy-Portable-x.y.z.zip`:

1. Install and sign in to WorkBuddy mainland edition first.
2. Extract the ZIP to a writable directory; do not run it from inside the archive.
3. Run `Start-WorkDaddy.cmd` at the top of the extracted directory, or run `WorkDaddyLauncher.exe` directly.
4. Run `Stop-WorkDaddy.cmd` to stop the background service.

Portable packages do not create desktop shortcuts or uninstall entries; account backups and runtime data remain under `%APPDATA%\WorkDaddy` and do not move with the ZIP. Do not run the installed and portable copies together, or two portable copies together. Portable does not use the in-panel updater: run `Stop-WorkDaddy.cmd`, confirm the old process has stopped, then extract the newer ZIP. Choose Setup.exe when you want a persistent installation and desktop shortcut.

### Enterprise / VPC clients

The installer detects the WorkBuddy mainland client on the machine and shows its path and version. Enterprise users can click **Browse** to select their own `.exe`; no configuration files or environment variables need to be edited.

The selection is saved in WorkDaddy's personal data directory and preserved during updates. Run the installer again to change it or return to the auto-detected official client. WorkDaddy pins the selected client version, so confirm the client again through the installer after it is upgraded or moved.

### Session workspace recovery

Deleted session workspaces are not rebuilt automatically by default. Restore the directory manually if an old session needs it; to enable automatic recovery, set `WORKDADDY_REPAIR_MISSING_SESSION_WORKSPACES=1` before starting WorkDaddy. Missing directories are then rebuilt periodically.

### Build from source (developers)

Requires Node.js ≥ 22.13, Python, Go, and Inno Setup 6:

```bash
git clone https://github.com/ncbsz/WorkDaddy-xixi.git
cd WorkDaddy-xixi

# Create the Windows staging ZIP (bundled Node.js runtime and Go-built launcher)
WORKDADDY_BUILD_PROFILE=workbuddy-cn WORKDADDY_BUILD_VERSION=1.6.7 \
  WORKDADDY_GO=/path/to/go.exe WORKDADDY_PYTHON=/path/to/python.exe \
  bash scripts/build-win-zip.sh

# Build Setup.exe and Portable ZIP
powershell -ExecutionPolicy Bypass -File scripts/build-win-installer.ps1 \
  -Profile workbuddy-cn -Version 1.6.7 -IsccPath "C:\path\to\ISCC.exe"
```

Outputs go to `release/windows/`: `WorkDaddy-Setup-x.y.z.exe` and `WorkDaddy-Portable-x.y.z.zip`. `*-win64.zip` is only a temporary installer build input, not a release package.

---

## How it works

**CDP injection · the official installation is never modified**

```text
┌─────────────┐  --remote-debugging-port=9222  ┌──────────────┐
│  WorkBuddy  │ <───────────────────────────> │  WorkDaddy   │
│  (Electron) │       Chrome DevTools          │   daemon.js  │
│             │        Protocol (CDP)          │              │
│  Renderer   │  ←── Runtime.evaluate ────     │  HTTP :47832 │
│  Bottom     │      inject.js                 │  Local API   │
└─────────────┘                                └──────────────┘
```

1. **Unmodified WorkBuddy binary:** the launcher adds `--remote-debugging-port=9222` when starting WorkBuddy. The binary and signature remain untouched.
2. **CDP connection:** the daemon watches login and authentication network events, with a file watcher as a fallback, and backs up the current login by `account.uid` to a stable directory on every login or token refresh.
3. **Injected UI:** `Runtime.evaluate` runs `inject.js` in the renderer, adding the robot button and the Accounts / Theme / Sessions / Models / Enhance / Automation / Computer / About pages.
4. **Local HTTP API:** the daemon listens on `127.0.0.1:47832`; the panel calls it for account switching, theme application, growth progress, permission prompt settings, sleep control, and more.
5. **Clear data boundaries:** account backups and local configuration stay local. Login and credit features call WorkBuddy's official API; update checks call GitHub Releases (and Gitee Releases when a Gitee mirror is configured). Explicit model connectivity tests send requests and the corresponding API key to the model service you configured.

> Why CDP instead of an official plugin mechanism? It connects directly to the running app, detects login changes at the event level, and injects UI and style patches. WorkBuddy updates generally keep working as long as its interface does not change substantially.

---

## Usage

### Panel

Click the robot button in the lower-right corner of the WorkBuddy window and choose a tab:

| Tab            | Purpose                                                                                                                                   |
| -------------- | ----------------------------------------------------------------------------------------------------------------------------------------- |
| **Accounts**   | View account count, credits, model rate limits and estimated reset times, check-in status, consecutive active days, growth progress, and Buddy travel status; switch, delete, or add accounts; import/export encrypted backups; manage personalization sync and the primary account in Account settings |
| **Theme**      | Manage six themes (including Follow system), wallpapers, avatars, and backgrounds; Follow system tracks the OS dark/light mode automatically |
| **Sessions**   | Filter by account and date, copy or delete in bulk, and configure automatic session or workspace copying when switching accounts          |
| **Models**     | Manage current and alternative models, including backup, copy, edit, enable, connectivity test, and bulk delete                            |
| **Enhance**    | Configure quiet approvals, auto-continue, session branching, prompt stashing, and quick phrases                                             |
| **Automation** | Discover and import tasks from GitHub / Gitee, create tasks with WorkBuddy, manage triggers and run logs, and export JSON / ZIP           |
| **Computer**   | Allow or prevent sleep, or restore normal sleep after all AI tasks finish                                                                 |
| **About**      | View version and project information, check for and install updates, and choose Chinese or English                                        |

**Composer tools:** enable **Stash prompts** and **Quick phrases** separately in **Enhance** to show their buttons in the composer toolbar. Stashing adds the current draft (text, images, files, quotes, **unchanged**) to WorkBuddy's pending send queue and pauses automatic sending. The composer is cleared afterward, and queued items are kept per conversation for sending, editing, or deleting. Quick phrases can be added, edited, and managed in bulk in Enhance and sent from the composer toolbar; sending does not delete them.

**Personalization sync:** open **Account settings → Sync personalization**:

1. Choose **Share across accounts** and pick the primary account (in independent mode, selecting a primary account switches to shared mode automatically and checks it).
2. After saving, the primary account's personalization files (`IDENTITY.md` / `USER.md` / `SOUL.md` / `MEMORY.md` / workspace state) and long-term memory profile (User Memory Profile) are applied to the current account, and synced to the target account on later switches through WorkDaddy.
3. Only edits on the primary account are used as the source; edits on other accounts are overwritten by the primary account on the next sync, with a backup saved to `%APPDATA%\WorkDaddy\persona\backups\`.
4. The primary account can be changed at any time; if its profile is unavailable, sync falls back to the `persona\shared-memory.md` baseline.

### Automation

Save repetitive actions as tasks, for example checking account credits, showing conditional reminders, or sending a message in a specific conversation and waiting for a reply.

1. Open **Automation** to browse tasks in public repositories through **Discover tasks**, or use **Create with WorkBuddy** to describe what you need. WorkBuddy generates the task in a new conversation and adds it to the list when done; **View capabilities** lists the currently supported operations.
2. Choose a trigger: run manually, or respond to events such as client loading, panel opening, page readiness, and account switching. Schedules support intervals, daily, weekly, monthly, or a specific time.
3. Enable, disable, edit, or copy tasks from the list. Manual tasks can run immediately; event and scheduled tasks run according to configuration. Stop a running task when needed and inspect **Run logs** for results and failed steps.

**Import and export:** import tasks from public GitHub / Gitee repositories through **Discover tasks**. Imported tasks stay disabled, existing tasks with the same ID are not overwritten, and incompatible tasks show the reason. Use bulk actions to export: one task produces JSON, multiple tasks produce a ZIP.

#### Submit public tasks

**Discover tasks** lists tasks from public GitHub and Gitee repositories. Sample task JSON is available in [`examples/automation-packages`](examples/automation-packages):

1. Create a public repository with a `tasks/` directory.
2. Put your task JSON files in `tasks/` (up to 1 MiB per file, up to 200 tasks per repository).
3. Commit and push to GitHub or Gitee.
4. Add the keyword `WorkDaddyAutomationRepository` to the repository description.

Repositories following this convention appear in **Discover tasks** after the next refresh (search results are cached for 10 minutes). Importing only reads files and checks compatibility; tasks are not executed and stay disabled, and existing tasks with the same ID are not overwritten.

Task definitions are stored locally and executed by the WorkDaddy daemon. Scheduled and event triggers require the daemon to keep running; steps that interact with pages also require WorkBuddy to be available. Task exports exclude account backups and run logs. The Automation page does not import local JSON / ZIP files.

### Move accounts to another computer

Use **Export** and **Import** at the top-right of the Accounts page:

1. On the old computer, open WorkDaddy, click **Export**, and save the generated `WorkDaddy-账号导出-YYYY-MM-DD.json` file.
2. Transfer the file securely to the new computer, then install and launch WorkDaddy there.
3. Click **Import** on the Accounts page and select the file. Restored accounts become available in the account list.

Current exports use your password, a fresh random salt per export, and AES-256-GCM encryption. The password is not stored in the export. The file still contains tokens that can restore login sessions, so protect it like a password and delete unneeded copies after migration. Legacy v1 exports can still be imported.

---

## Security and privacy

- **Local data first:** account backups, themes, and local configuration are not uploaded in the background. Login and credit features call WorkBuddy's official API; update checks access GitHub Releases (and Gitee Releases when a Gitee mirror is configured); explicit model connectivity tests send requests and the corresponding API key to the third-party model service you configured.
- **No telemetry:** WorkDaddy does not upload install counters, activity counters, error reports, or usage logs.
- A separate `SECURITY.md` may provide an expanded threat model; when absent, this section is the security and privacy overview.

---

## Contributing

- Branches: **`main` is the only long-lived branch** in this repository. Features, fixes, and documentation changes go directly to `main`; pushes run syntax checks and the full test suite in GitHub Actions.
- Issues are welcome. For code PRs, please use `main` as the base branch.
- Before submitting, run `node --check scripts/*.js` and `node --test test/*.test.js` locally.

---

## License and disclaimer

This project is licensed under the **[GNU Affero General Public License v3.0](LICENSE)** (`SPDX-License-Identifier: AGPL-3.0-or-later`).

- WorkDaddy enhances the local WorkBuddy mainland desktop client's UI and usability and **is not affiliated with the official WorkBuddy product**.
- WorkBuddy, its trademarks, and official assets belong to their respective owners. This project is not officially authorized or endorsed by WorkBuddy.
- Third-party themes, wallpapers, and background images are provided for demonstration; check their rights before commercial use.
