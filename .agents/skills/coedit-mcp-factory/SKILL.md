---
name: coedit-mcp-factory
description: Builds and registers local MCP servers for any unseen desktop or creative app using REA surface discovery (probe_app_surface), hardened Python/Node templates, handshake tests, and cross-agent registration.
---

# CoEdit MCP Factory

When the user wants CoEdit to control an app without a built-in bridge:

## 1. Discover App & Legal Automation Surfaces

1. Call `discover_installed_apps`, then `probe_app_surface(app_name_or_path)`.
   - `probe_app_surface` automatically caches each discovered surface profile under `.coedit/app_surfaces/<slug>.json` (`recommended_tier`, `fast_load_strategy`, URL schemes, ASAR/CLI paths, official MCP recommendations) so later sessions load files immediately without re-scanning.
   - Never crack, patch signed binaries, strip signatures, or bypass licenses/DRM.
2. Deepen inspection read-only with REA (via connected MCP tools or CLI):
   - Electron / JS package (`electron_asar`): `rea analyze-javascript-application "<asar>" --detail summary --json`
   - Packaged artifact / PE / Mach-O metadata: `rea inspect-artifact "<path>" --json`
   - macOS bundle metadata / URL schemes: `rea inspect-plist "<Info.plist>" --json`
   - Local SQLite app databases: `rea inspect-sqlite-database "<db_path>" --json`
   - Desktop app folders & state: `rea inspect-desktop-application "<dir>" --json`
   - Desktop Accessibility / UI controls: `inspect_ui_tree` (`coedit-pc-control`) or `rea observe-native-ui` / `rea capture-native-ui-scenario`.

## 2. Choose the Highest-Reliability Tier

- **Tier 1 (CLI / Headless Flags / Local Scripting API):** Wrap subcommands with `subprocess.run(..., shell=False, timeout=...)` or Node `execFile`, strict input validation, and structured JSON envelopes (`ok`, `error`, `next_step`).
- **Tier 2 (Config / Project File / SQLite / URL Scheme / Local IPC):** Always take timestamped backups under `.coedit/backups/<slug>/` via `_backup_before_write` before modifying app files; validate paths inside expected directories.
- **Tier 3 (Consented UI Sync Fallback):** Use `sync_ui_and_verify` (`coedit-pc-control` + `coedit-vision`) backed by the Single GUI Lock (`acquire_ui_lock` / `release_ui_lock`) and before/after visual verification.

## 3. MCP Engineering Standards

- Follow `mcp-builder` quality rules:
  - Keep every tool name `<= 42` characters so `mcp_<server>_<tool>` fits client 64-char limits.
  - Keep `stdout` strictly pure stdio JSON-RPC (log diagnostics to `stderr` only).
  - Gate every state-mutating, filesystem-writing, CLI-mutating, or UI-driving tool behind `has_user_consent(APP_NAME)`. Keep read-only discovery tools consent-free.
  - Normalize app paths cleanly across Windows, macOS, and Linux using `common.platform_paths`.
  - Return structured error codes (`{"ok": False, "error": "..."}`) — never raise raw tracebacks or falsely return `"ok": True` if any nested focus/screenshot step fails.

## 4. Scaffold, Test & Register

1. Call `scaffold_and_register_mcp(app_name, executable_name, runtime="python"|"node", include_ui_sync=True, register_everywhere=False)` to generate the server under `mcp-servers/custom/<slug>_mcp/` and run its automated stdio handshake + `healthcheck` verification test.
2. Add your REA-verified domain tools and write real unit tests covering both success and error/consent-gate paths.
3. Run `npm run audit:contracts` and your test suite (`uv run pytest` or `node --test`).
4. Obtain explicit user consent via `record_user_consent` (`app_name: "<slug>"` or `"mcp-factory"`), then re-run `scaffold_and_register_mcp(..., register_everywhere=True)` so Antigravity, OpenCode, Claude Code, and Cursor pick up the verified server cleanly.
