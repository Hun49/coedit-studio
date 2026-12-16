# CoEdit Engine <-> Desktop UI Contract

This contract cleanly decouples the **pure Node.js CoEdit Engine** (`services/coedit-engine/`) from any frontend UI (including custom React / Vite / Next.js UIs).

## Connection & Auth

- **Loopback only**: Engine binds `127.0.0.1:<port>`.
- **Auth header**: Send `Authorization: Bearer <token>` on every `/api/*` HTTP request.
- **Media / WebSocket token**: `<video>`, `<img>`, and WebSocket connections pass `?token=<token>` via `CoEditClient.mediaUrl()`, `CoEditClient.thumbUrl()`, and `client.wsUrl`.
- **Vite / Dev UI override**: Run `COEDIT_UI_URL=http://localhost:5173 npm run app` and Electron loads your live UI dev server while `window.coeditDesktop.getEngineConnection()` provides `{ baseUrl, wsUrl, token }`.
- **Built-in SDK mount**: Static browsers can import `/sdk/coedit-client.mjs` directly from the Engine or import `@coedit/client` (`packages/coedit-client/`).

## Left Sidebar Chat-Is-a-Project Persistence

- Every chat thread maps 1:1 to a folder under `projects/<slug>/` (`project.json`, `messages.json`, `brief.json`, `qa-report.md`, `inputs/`, `working/`, `preview/`, `outputs/`).
- `GET /api/projects` returns all chats/projects sorted newest-first (`slug`, `title`, `phase`, `updated_at_ms`, `messageCount`, `inputsCount`, `outputsCount`, `latestThumbTarget`).
- `POST /api/projects` creates a brand-new `projects/<slug>-<timestamp>/` project.
- Dropping files while no project is active calls `createProject` + `importPaths`/`uploadFiles`. Dropping files while inside a project calls `importPaths`/`uploadFiles` on that active project.

## REST Endpoints

| Endpoint | Method | Purpose |
| :--- | :--- | :--- |
| `/api/health` | `GET` | Liveness, active root, platform, live workers |
| `/api/onboarding/detect` | `GET` | CLI agents (`agy`, `claude`, `opencode`, `codex`), runtimes, scanned creative apps (`?refresh=1`) |
| `/api/onboarding/setup` | `POST` | Saves CLI driver, consents, optional provider keys, custom apps, and queues custom MCP provisioning |
| `/api/tooling` | `GET` | 9+ MCP servers, tool counts, generalized `domains`, skills, apps, `providers`, `browser`, `uiLock`, `qaState`, `consent` |
| `/api/providers` | `GET` / `POST` | Inspect or save API keys (`GEMINI_API_KEY`, etc.) into `.coedit/secrets.env` (`0600`; returns booleans only) |
| `/api/workspace` | `GET` / `POST` | Get or switch active CoEdit workspace root |
| `/api/consent` | `GET` / `POST` | Read or toggle app permissions in `.coedit/consent.json` |
| `/api/toolchain` | `GET` | Inspect CoEdit-managed toolchain (`~/.coedit/tools/`), installed versions & updates |
| `/api/toolchain/install` | `POST` | One-click consented download/install of missing runtimes (`node`, `uv`, `ffmpeg`, `venv`, `opencode`, `gemini_cli`, `playwright`, `rea`) |
| `/api/toolchain/update` | `POST` | Self-update outdated CoEdit-managed runtimes in `~/.coedit/tools/` |
| `/api/capabilities` | `GET` | List capability approval requests, installed third-party skills/tools, and `external-catalog.json` |
| `/api/capabilities/request` | `POST` | Queue a trusted install request (skill, npm/npx CLI, or plugin) for UI confirmation |
| `/api/capabilities/decide` | `POST` | Approve & install (or deny) a pending capability request cleanly inside Engine |
| `/api/ui-lock/release` | `POST` | Force or yield `.coedit/ui_lock.json` |
| `/api/projects` | `GET` / `POST` | List chat projects or create new project |
| `/api/projects/:slug` | `GET` / `PATCH` / `DELETE` | Full project detail (`messages`, `brief`, `state`, `files`), rename, or delete |
| `/api/projects/:slug/upload` | `POST` | Multipart streaming file upload into `inputs/` (`accepted`, `rejected`) |
| `/api/projects/:slug/import-paths` | `POST` | Non-destructive local path copy from OS drop/file picker into `inputs/` |
| `/api/projects/:slug/media/:bucket/:file` | `GET` | HTTP `206 Partial Content` byte-range streaming |
| `/api/projects/:slug/thumb/:bucket/:file` | `GET` | Cached video first-frame JPEG or image passthrough |
| `/api/projects/:slug/chat` | `POST` | Appends user message & dispatches turn (`mode: "steer" \| "queue"`) |
| `/api/projects/:slug/abort` | `POST` | Stops active agent turn and clears pending queue |
| `/api/projects/:slug/checkpoint` | `POST` | Runs Python `update_checkpoint` (validates files + QA evidence, supports rewind on `approved: false`) and notifies active agent |
| `/api/projects/:slug/revise` | `POST` | Runs `reset_project_for_revision` (archives generated drafts into `archive/vN/` keeping `inputs/` untouched) and triggers remake chat |
| `/api/projects/:slug/shell` | `POST` | Runs bounded shell command inside `projects/<slug>/` |
| `/api/projects/:slug/shell/stop` | `POST` | Terminates active console command by `runId` |
| `/api/projects/:slug/open-terminal` | `POST` | Opens Windows Terminal/PowerShell, macOS Terminal, or Linux terminal in project folder |

## WebSocket Events (`/ws?token=...`)

- `engine.connected`: Initial connection confirmation.
- `agent.init`: Session initialized (`{ slug, conversationId, toolsCount, permissionMode }`).
- `agent.delta`: Streaming token fragment (`{ slug, textDelta, state, stepIndex }`).
- `agent.steer`: Active turn paused cleanly to adjust to a live mid-work user prompt (`{ slug, messageId, message }`).
- `agent.tool`: Tool invocation update (`{ slug, tool: { name, state, parameters, output, error, durationSeconds } }`).
- `agent.subagents`: Parallel worker telemetry (`{ slug, subagents, workers }`).
- `agent.callout`: Detected structured notice (e.g., `consent_required` for `{ appName, message }`).
- `agent.result`: Turn complete & saved (`{ slug, status, response, durationSeconds, usage, message }`).
- `agent.error`: Turn error or abort (`{ slug, error, message }`).
- `project.updated`: Files, `project.json`, `brief.json`, or `messages.json` changed (`{ slug }`).
- `tooling.updated`, `ui_lock.updated`, `consent.updated`, `qa.updated`, `capabilities.updated`: Live `.coedit/` state changes.
- `setup.progress`: Live toolchain & capability installer progress (`{ kind, target, status, percent, message }`).
- `onboarding.progress`: Background REA + MCP Factory progress (`{ appId, label, stage, ok, message }`).
- `console.data`: Live shell/stderr stream (`{ slug, runId, stream, chunk, exitCode }`).

## Electron Preload Bridge (`window.coeditDesktop`)

- `getEngineConnection()` -> `{ baseUrl, wsUrl, token }`
- `pickMediaFiles()` -> `string[]` (native OS file picker for media/3D/text inputs)
- `pickApplication()` -> `string | null` (native OS picker for `.exe` / `.app` custom app addition)
- `pickWorkspaceFolder()` -> `string | null`
- `getPathsForFiles(fileList)` -> `string[]` (Electron `webUtils.getPathForFile`)
- `revealInFolder(absPath)` -> opens OS Finder/Explorer focused on file
- `openPath(absPath)` -> opens file in default OS app
- `copyText(text)` -> writes text safely to clipboard
- `windowControls`: `{ minimize(), maximizeOrRestore(), close() }`
