# CoEdit Desktop Migration Blueprint: Electron -> Tauri v2 (Post-Brain 2.0)

> **Status:** Deferred until CoEdit Brain 2.0, presets/templates, and core workflow tests stabilize on Electron.  
> **Enforced Immediately:** Every rule in Section 2 applies to all Brain 2.0, renderer UI, and `coedit-engine` changes made before migration.

## 1. Why Wait — And Why Migration Stays Clean

Measured repository boundaries (`CoEdit v0.8.0-beta.3`):
- **Electron host shell (`apps/coedit-desktop/electron/`):** `989` lines total (`main.mjs` `948`, `preload.cjs` `30`, `bundleSync.mjs` `11`).
- **Desktop runtime weight (`CoEdit.app/Contents/Frameworks`):** `252 MB` unpacked (`115 MB` macOS `.dmg`). Switching to Tauri v2 removes Chromium/Electron overhead cleanly (`~3–15 MB` shell + OS WebViews).
- **Renderer UI (`apps/coedit-desktop/renderer/`):** `6,692` lines of framework-free HTML/CSS/JS talking over HTTP/WebSocket to `services/coedit-engine` plus **14** narrow methods on `window.coeditDesktop` (`apps/coedit-desktop/electron/preload.cjs`).

### Frozen `window.coeditDesktop` Bridge Surface (`preload.cjs`)

1. `platform` (`darwin` | `win32` | `linux`)
2. `getEngineConnection()` -> `{ baseUrl, wsUrl, token, coeditRoot }`
3. `pickMediaFiles()` -> native dialog + `authorizeImportPaths(paths)`
4. `pickApplication()` -> native executable picker
5. `pickWorkspaceFolder()` -> folder picker + `ensurePackagedStudioWorkspace`
6. `commitWorkspaceFolder(folder)` -> validates path + saves workspace preference
7. `getPathsForFiles(files)` -> resolves dropped paths + `coedit:authorize-drop-paths`
8. `revealInFolder(absPath)` -> `resolveAllowedProjectPath` + reveal
9. `openPath(absPath)` -> `resolveAllowedProjectPath` + `BLOCKED_OPEN_EXTS` + open
10. `installUpdate(absPath)` -> verifies SHA-256 against `.coedit/update_state.json` inside `.coedit/updates` + launches installer
11. `copyText(text)` -> clipboard write
12. `windowControls.minimize()`
13. `windowControls.maximizeOrRestore()`
14. `windowControls.close()`

---

## 2. Mandatory Pre-Migration Engineering Rules

1. **Engine-First IPC Discipline:** Every Brain 2.0 feature, `llama-server` supervisor, file read/write, consent flow, QA check, preset, and live-thinking stream MUST live inside `services/coedit-engine` HTTP/WebSocket routes (`/api/*`), **never** as new Electron `ipcMain.handle(...)` channels.
2. **Freeze `window.coeditDesktop` & Renderer Isolation:** Do not import `electron`, `ipcRenderer`, `webUtils`, or `node:*` modules inside `apps/coedit-desktop/renderer/`. Always guard `window.coeditDesktop` access cleanly so headless/browser tests continue working. Enforced automatically by `scripts/validate_repo.mjs`.
3. **Single Drag-and-Drop Path Adapter:** `webUtils.getPathForFile` is Electron-specific; Tauri v2 uses `getCurrentWebview().onDragDropEvent(...)`. Keep path extraction behind `window.coeditDesktop.getPathsForFiles` / one adapter instead of assuming browser `File.path`.
4. **OS-WebView Safe Previews (`WKWebView`, `WebView2`, `WebKitGTK`):** All generated previews (`fastLane`, `coedit_media`, `render_html_motion_frames`) must output **baseline H.264 (`yuv420p`) MP4 + AAC audio** and standard PNG/WebP stills so Linux/macOS/Windows native WebViews play every clip without proprietary Chromium codec packs.
5. **Standard Web APIs Only in UI:** Avoid Electron `<webview>` tags and Chromium-exclusive DOM/CSS hacks; test native `<dialog>`, `showModal()`, `backdrop-filter`, and viewport sizing cleanly.
6. **Security Parity:** Any Rust replacement for `main.mjs` MUST replicate `resolveAllowedProjectPath`, `BLOCKED_OPEN_EXTS`, verified SHA-256 update checks, loopback auth tokens, single-instance locking, and explicit `authorizeImportPaths`.
7. **Bundle Size Accounting:** Bundling a Node.js engine sidecar (`~30–50+ MB`) + Brain 2.0 GGUF adds to Tauri's base binary; keep `services/coedit-engine` dependencies pure JS where possible and keep Brain 2.0 weights cleanly separable.

---

## 3. Phased Migration Checklist (Execute Post-Brain 2.0)

### Phase 0 — Pre-Flight & Boundary Checks
- [x] Enforce renderer/preload Electron isolation check in `scripts/validate_repo.mjs`.
- [ ] Verify every video preview output pipeline produces baseline H.264 `yuv420p` + AAC MP4 cleanly.
- [ ] Audit `services/coedit-engine` for zero hard native `.node` runtime blockers across `darwin-arm64`, `win32-x64`, and `linux-x64`.

### Phase 1 — Tauri v2 Shell Bootstrap (`apps/coedit-desktop/src-tauri/`)
- [ ] Initialize Tauri v2 Rust workspace targeting `apps/coedit-desktop/renderer/` with least-privilege capabilities.
- [ ] Replicate `main.mjs` startup: single-instance lock, workspace persistence + `studio-bundle` resource sync, sidecar spawn of `coedit-engine` over loopback + random token.

### Phase 2 — Port the 14 `window.coeditDesktop` Bridge Methods + Drag-Drop
- [ ] Add thin `renderer/tauri-bridge.js` shim active only under `__TAURI_INTERNALS__`, exposing identical `window.coeditDesktop` API.
- [ ] Implement Rust commands for dialogs (`tauri-plugin-dialog`), reveal/open (`resolve_allowed_project_path` + `BLOCKED_OPEN_EXTS` + `tauri-plugin-opener`), SHA-256 update verification, clipboard, window controls, and `onDragDropEvent` authorization.

### Phase 3 — Sidecar Lifecycle, Brain 2.0 Shutdown Hygiene & Release Matrix
- [ ] Guarantee `RunEvent::Exit` cleanly terminates `coedit-engine`, `llama-server`, and MCP children on all OSes.
- [ ] Wire cross-platform Tauri builds + `SHA256SUMS.txt` release artifacts.

### Phase 4 — Cross-Platform Acceptance Gate (Before Deleting `electron/`)
- [ ] Pass full E2E runtime & security tests (`/etc/passwd` block checks, hash mismatch update rejection, single-instance focus, preview `<video>` playback + drag-drop) on `WKWebView` (macOS), `WebView2` (Windows), and `WebKitGTK` (Linux).
- [ ] Confirm installer `.dmg`/`.exe`/`.AppImage` size & idle RSS savings before removing `apps/coedit-desktop/electron/`.
