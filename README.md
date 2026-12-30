<div align="center">

# 🧪 QA Workbench

### Write tests with AI. Run them safely on staging. Report bugs in minutes.

A desktop app for small QA teams: **the AI of your choice** (Claude Code, an API provider such as OpenAI, Gemini or Anthropic, or a local model) drafts the test cases and Playwright / Appium scripts, a person approves them, and every run goes through a **production guard** that only lets traffic reach staging.

[![Electron 45](https://img.shields.io/badge/Electron-45-47848F?logo=electron&logoColor=white)](https://www.electronjs.org)
[![React 19](https://img.shields.io/badge/React-19-61DAFB?logo=react&logoColor=black)](https://react.dev)
[![TypeScript 6.0](https://img.shields.io/badge/TypeScript-6.0-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org)
[![Node.js 22.12+](https://img.shields.io/badge/Node.js-22.12%2B-339933?logo=nodedotjs&logoColor=white)](https://nodejs.org)
[![Playwright 1.66](https://img.shields.io/badge/Playwright-1.66-2EAD33?logo=playwright&logoColor=white)](https://playwright.dev)
![macOS | Windows](https://img.shields.io/badge/macOS%20%7C%20Windows-555555)
[![License: MIT](https://img.shields.io/badge/License-MIT-22c55e.svg)](LICENSE)
![Status: early development](https://img.shields.io/badge/status-early%20development-f59e0b)

[**🚀 Get started**](#-get-started) · [🧭 How it works](#-how-it-works) · [🛡️ Safety](#%EF%B8%8F-safety-by-design) · [🗺️ Roadmap](#%EF%B8%8F-roadmap) · [🔧 Developers](#-for-developers)

<br>

<img src=".github/readme/setup-screen.png" alt="QA Workbench first-run screen: a dark window with a slowly moving, colour-shifting field of block characters behind a card titled 'Set up your data folder', with three numbered steps (data folder, your name, short code) and a 'Create data folder' button." width="100%">

<sub>First-run setup. The background is a live ASCII field whose colours drift through a new palette every few seconds.</sub>

</div>

---

## ✨ What it does

<table>
<tr>
<td width="33%" valign="top">

### 📁 One place per app
Each app under test is a **project**: staging URLs, allowed hosts, test accounts, documents and release notes.

</td>
<td width="33%" valign="top">

### 🤖 AI-drafted tests
The AI (Claude Code, or a model you reach with an API key) reads your docs and source, then proposes **test cases and scripts**. Nothing is saved until you approve it.

</td>
<td width="33%" valign="top">

### ✅ You stay in control
Every AI change is a proposal you **approve or reject**. Approvals are written all-or-nothing, even if the app crashes halfway.

</td>
</tr>
<tr>
<td valign="top">

### 🛡️ Production guard
Test browsers can only reach **allow-listed staging hosts**. Production gets a `403` and never sees a request.

</td>
<td valign="top">

### ▶️ Pinned test runtime
The app installs its own Node, Playwright and browsers, **pinned and checksum-verified**, so every QA runs the same versions.

</td>
<td valign="top">

### 🐞 Evidence → Jira
Screenshots, traces and logs for every run, plus a **Jira bug draft** you review before it is filed.

</td>
</tr>
</table>

---

## 🧭 How it works

<div align="center">
<img src=".github/readme/journey.svg" alt="QA Workbench journey: the QA adds a project, the AI (Claude Code or an API provider) drafts tests, the QA approves them, the app saves them atomically, scripts run through the production guard to the staging app only, production is blocked, results become evidence and a Jira bug draft." width="100%">
</div>

1. **Prepare.** Add the app: staging URLs, the hosts tests may reach, documents and test accounts.
2. **Design + approve.** The AI drafts test cases and scripts: Claude Code running headless on your machine, or a model from the API provider you set up (a local model keeps everything on your computer). You approve or send them back.
3. **Run on staging.** Scripts run in the app's own pinned runtime. All their traffic goes through the production guard.
4. **Report.** Results, screenshots and traces are kept per run. A failed test becomes a Jira bug draft.

> [!NOTE]
> The AI never writes into your project directly. It writes a proposal; the app applies it only after a person approves it.

---

## 🏗️ Architecture

<div align="center">
<img src=".github/readme/architecture.svg" alt="QA Workbench architecture: the React UI talks to the Electron main process only through a preload bridge and an IPC gate; the main process holds the approval service, FileStore, JobRunner and runtime installer; an index worker and the production guard run as separate utility processes; the guard lets test traffic reach staging and blocks production." width="100%">
</div>

<details>
<summary><b>Read the diagram</b></summary>

| Part | Runs in | Job |
|---|---|---|
| **React UI** | Sandboxed renderer (`app://`) | Screens only; no Node, no file or network access of its own |
| **Preload bridge** | Renderer preload | Exposes one function, `invoke()`, for an allow-listed set of channels |
| **IPC gate** | Main process | Checks the sender's origin and validates every request with zod |
| **ApprovalService** | Main process | Applies approved AI proposals all-or-nothing through a journal |
| **FileStore** | Main process | The only reader and writer of the data folder: path containment, schema checks, atomic writes |
| **JobRunner** | Main process | Background jobs with locks, cancel, input prompts and secret masking |
| **Runtime installer** | Main process (job) | Installs the pinned test runtime; browser archives are SHA-256 checked |
| **Index worker** | Utility process | SQLite index of projects, test cases and runs, rebuilt from the data folder |
| **Production guard** | Utility process | Local proxy per run: host allow list, DNS checks, fail closed |

</details>

---

## 🛡️ Safety by design

| | Rule | How it is enforced |
|:-:|---|---|
| 🚧 | **Tests only reach staging** | Every test request goes through the guard. Hosts are canonicalised and matched against the allow list (deny wins). The resolved address is checked again after DNS: loopback, private and link-local addresses are refused unless that host is listed by exact name. If the guard stops, traffic stops. |
| 🔒 | **The UI cannot touch your machine** | Sandboxed renderer, context isolation, no Node integration, strict CSP, no new windows or navigation, Electron fuses set in the build. |
| 📨 | **Narrow, checked IPC** | One `invoke()` function, an allow-list of channels, origin check and zod validation in the main process. |
| 🔑 | **Secrets stay in the main process** | The Jira token and AI provider API keys are encrypted with the OS keychain (`safeStorage`) and are never sent to the UI or written to logs. An API key is only ever sent to the address it was entered for. Test-account passwords are staging-only by design. |
| 🤖 | **The AI has no shell, web or code tools** | Claude Code runs restricted, and its tool list is checked at the start of every job. A model on an API key gets only the app's own file tools, and every tool call is checked before it runs. Data goes only to the AI provider you accepted in Settings. |
| 📂 | **Files stay in the data folder** | Every path built from user or AI input is checked to stay inside it, including symlinks. |
| ✍️ | **People approve AI output** | Proposals are staged and applied only after approval, with a crash-safe journal. |

---

## 🚀 Get started

### What you need

| | You need | Check |
|:-:|---|---|
| 💻 | macOS or Windows | |
| 🟢 | **Node.js 22.12 or newer** | `node -v` |
| 📦 | **Git** | `git --version` |
| 🤖 | **One AI provider** (for the AI features): Claude Code signed in, an API key (OpenAI-compatible, Gemini or Anthropic), or a local model server such as Ollama | `claude --version`, or **Settings → AI providers → Test connection** |

### 1️⃣ Clone and install

```bash
git clone https://github.com/KhotChaitanya/qa-workbench.git
cd qa-workbench
npm install
```

> [!TIP]
> If the app does not start because Electron is missing, run `node node_modules/electron/install.js` once.

### 2️⃣ Start the app

```bash
npm run dev
```

### 3️⃣ Set up your data folder

On first launch the app asks where to keep your data (default `~/QA-Workbench`), your name and a short code that tags your test data.

> [!WARNING]
> Keep the data folder **outside** Google Drive, OneDrive or iCloud. Sync tools can lock or half-copy files while the app writes them.

### 4️⃣ Install the test runtime

Before the first run, the app downloads and verifies its own Node packages, Playwright and browsers (the install button arrives with the Run screen). It happens once per version and can be cancelled and resumed.

---

## 🗺️ Roadmap

| Area | Status |
|---|---|
| Data folder, file store, schema checks, SQLite index | ✅ Done |
| Approval flow for AI proposals (crash-safe) | ✅ Done |
| Background jobs: locks, cancel, prompts, secret masking | ✅ Done |
| Production guard proxy | ✅ Done |
| Pinned test runtime with verified downloads | ✅ Done |
| Notification centre (in-app + desktop) | ✅ Done |
| AI providers: Claude Code, or an API key (OpenAI-compatible incl. local models, OpenAI Responses, Gemini, Anthropic) | 🧪 Built; live runs and model checks pending |
| Electron hardening pass, retention and disk checks | 🔜 Next |
| Config, Knowledge, Test Design, Automation, Run screens | 🔜 Planned |
| Results, Jira bug drafts, Dashboard, Explore | 🔜 Planned |
| Android (Appium) support | 🔜 Planned |

---

## 🔧 For developers

### Commands

| Command | What it does |
|---|---|
| `npm run dev` | Run the app with hot reload |
| `npm run build` | Build main, preload and renderer into `out/` |
| `npm start` | Run the built app |
| `npm test` | Unit tests (Vitest) |
| `npm run typecheck` | TypeScript checks for main and renderer |
| `npm run lint` | ESLint, zero warnings allowed |
| `npm run dist:mac` | Build a macOS `.dmg` |
| `npm run dist:win` | Build a Windows installer (NSIS) |

> [!IMPORTANT]
> Before a change is merged, `typecheck`, `test`, `lint` and `build` must all pass.

### Project layout

```text
src/
├── main/                 Electron main process
│   ├── index.ts          start-up: windows, services, workers
│   ├── ipc.ts            IPC handlers (origin check + zod)
│   ├── security/         pure security rules (origins, paths, permissions)
│   └── core/
│       ├── dataFolder/   setup, identity, synced-folder warnings
│       ├── fileStore.ts  validated, contained, atomic file access
│       ├── schemas/      JSON schemas for data files
│       ├── index/        SQLite index (utility process)
│       ├── approvals/    staged AI output and the approval journal
│       ├── jobs/         job runner, process trees, masking
│       ├── ai/           AI jobs: Claude Code or the agent engine (API providers)
│       ├── guard/        production guard proxy
│       ├── runtime/      pinned test runtime: status and install
│       ├── notifications/ in-app and desktop notifications
│       └── secrets/      encrypted secret store
├── preload/              sandboxed bridge: window.qawb.invoke
├── shared/               channel allow-list and IPC schemas
└── renderer/             React UI
runtime/                  pinned test runtime (manifest + lockfile)
scripts/                  build helpers
```

<details>
<summary><b>Adding an IPC channel</b></summary>

1. Add the name to `src/shared/channels.ts`.
2. Add request and response schemas to `src/shared/ipc.ts`.
3. Register it with `handle()` in `src/main/ipc.ts`, which does the origin check and validation.

Never use `ipcMain.on` or expose `ipcRenderer` to the UI.

</details>

### Tech stack

Electron 45 · electron-vite 6 (Vite 8) · React 19 · TypeScript 6.0 · zod 4 · ajv 8 · better-sqlite3 · Vitest · ESLint 10 · electron-builder 26

Test runtime: Node 24 · @playwright/test 1.66 · @playwright/mcp · WebdriverIO 10

---

## 🤝 Contributing

Ideas, bug reports and pull requests are welcome.

1. Fork the repo and create a branch: `git checkout -b my-change`
2. Make your change and run `npm run typecheck && npm test && npm run lint && npm run build`
3. Open a pull request that explains what changed and why

> [!IMPORTANT]
> Keep the safety rules intact: no Node in the renderer, no new IPC channel without a schema and an origin check, and no test traffic that bypasses the production guard.

---

<div align="center">

**[MIT](LICENSE) © 2026 Chaitanya Khot**

Made for QA teams who want AI help without risking production.

</div>
