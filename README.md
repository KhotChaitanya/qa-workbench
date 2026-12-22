# QA Workbench

A desktop app (macOS and Windows) for a small QA team. It helps write test cases and Playwright / Appium scripts for **staging** apps, runs them behind a guard that blocks production hosts, collects evidence and drafts Jira bugs.

> Status: early development (v0.1.0). The core services are in place; most feature screens are not built yet. See [What works today](#what-works-today).

## What it does

| Area | What the user gets |
|---|---|
| Config | Projects (apps under test), staging URLs, blocked production domains and packages, test accounts |
| Knowledge | Uploaded documents, release notes and synced source code the AI can read |
| Test Design | AI-drafted test cases, reviewed and approved by a person before they are saved |
| Automation | AI-written Playwright (web) and Appium (Android) scripts, also approved before saving |
| Run | Runs scripts in a pinned, app-managed test runtime, behind the production guard |
| Results | Run records with screenshots, traces, logs and guard blocks; Jira bug drafts |
| Dashboard / Explore | Run history and AI-led exploratory sessions on staging |

The AI part uses the Claude Code CLI on the user's machine (headless). Every file the AI proposes is staged and needs a person's approval before it is written.

## Safety model

- **Production guard.** Test traffic goes through a local proxy (one per run, on 127.0.0.1). Only hosts on the project's allow list get through; blocked hosts, IP literals and private addresses are refused after DNS resolution. If the guard is down, traffic fails closed.
- **Locked-down Electron.** Sandboxed renderer, context isolation, no Node in the renderer, strict CSP, a custom `app://` protocol, and fuses set in the build.
- **Narrow IPC.** The preload exposes one `invoke` function for an allow-listed set of channels. Every request and response is checked with zod in the main process.
- **Secrets stay in the main process.** The Jira token is encrypted with the OS keychain (`safeStorage`) and never reaches the renderer or logs. Test-account passwords are staging-only by design.
- **Path containment.** Any path built from user or AI input is checked to stay inside the data folder.

## Tech stack

Electron 45 · electron-vite 6 (Vite 8) · React 19 · TypeScript 6.0 · zod 4 · ajv 8 · better-sqlite3 · Vitest · ESLint 10 · electron-builder 26

Test runtime (installed by the app, pinned in `runtime/`): Node 24, @playwright/test 1.66, @playwright/mcp, WebdriverIO 10.

## Getting started

**Requirements:** Node.js 22.12 or newer, npm, and macOS or Windows.

```bash
git clone git@github.com:KhotChaitanya/qa-workbench.git
cd qa-workbench
npm install
# If Electron did not download its binary:
node node_modules/electron/install.js

npm run dev        # start the app with hot reload
```

On first launch the app asks for a **data folder** (default `~/QA-Workbench`) and your name and short code. Keep the data folder outside Google Drive, OneDrive or iCloud.

## Scripts

| Command | What it does |
|---|---|
| `npm run dev` | Run the app in development mode |
| `npm run build` | Build main, preload and renderer into `out/` |
| `npm start` | Run the built app |
| `npm test` | Unit tests (Vitest) |
| `npm run typecheck` | TypeScript checks for main and renderer |
| `npm run lint` | ESLint, zero warnings allowed |
| `npm run dist:mac` | Build a macOS `.dmg` (fetches the pinned Node first) |
| `npm run dist:win` | Build a Windows installer (NSIS) |

Before a change is merged, `typecheck`, `test`, `lint` and `build` must all pass.

## Project layout

```
src/
  main/              Electron main process
    index.ts         app start-up, windows, services
    ipc.ts           IPC handlers (origin check + zod parsing)
    security/        pure security rules (trusted origin, paths, permissions)
    core/
      dataFolder/    data folder setup, identity, warnings
      fileStore.ts   validated reads/writes inside the data folder
      schemas/       JSON schemas for data files (ajv)
      index/         SQLite index of projects, test cases and runs
      approvals/     staged AI output and the approval flow
      jobs/          background job runner with locks and cancel
      guard/         production guard proxy (rules, control channel, log)
      runtime/       pinned test runtime: status and verified install
      secrets/       encrypted secret store
  preload/           sandboxed preload, exposes window.qawb.invoke
  shared/            channel allow-list and IPC schemas
  renderer/          React UI
runtime/             pinned test runtime manifest and package lock
scripts/             build helpers (pinned Node download)
```

## What works today

- Data folder setup with identity, synced-folder warnings and a read-only mode for newer data versions
- Validated file store, schema-version gate and SQLite index
- Approval flow for AI-proposed files
- Background jobs with locks, progress and cancel
- Production guard proxy with host rules, post-DNS checks, a control channel and a guard log
- Pinned test runtime with verified downloads, resume and atomic upgrade/rollback
- Dark UI shell with the setup screen

Next: notifications, Electron hardening, retention, then the Config, Knowledge, Test Design, Automation and Run screens, and Android support.

## License

Private project. All rights reserved.
