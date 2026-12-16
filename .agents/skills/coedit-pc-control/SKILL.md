---
name: coedit-pc-control
description: Consented desktop UI automation on Windows and macOS with Single GUI Lock coordination and screenshot verification via coedit-vision.
---

# CoEdit Consented PC & App Control

Use `coedit-pc-control` (`pc` MCP) whenever a desktop creative app requires GUI clicks, menu navigation, dialog confirmations, or keyboard shortcuts that have no CLI/API equivalent.

The bundled controller supports inspect/focus/click/type/hotkey actions on Windows and macOS. On Linux it only lists and focuses windows (requires `wmctrl`); editing actions and UI-tree inspection are not implemented. Report that limitation when relevant. CoEdit has no general app-close operation; leave apps open unless the user closes them.

## Cooperative Single GUI Lock & Verification Loop

1. **Consent First (Mandatory & Scoped)**:
   - Call `get_consent_status` first. Consent ledger entries enforce scopes (`ui-and-bridge`, `ui-only`, `bridge-only`, `draft-only`, `mcp-factory`, `read-only`). Granting the broad `all-desktop-apps` wildcard authorizes desktop control across all apps lacking an explicit `granted: false` denial—tell the user clearly before requesting or recording `all-desktop-apps` instead of a narrower app grant.
2. **Coordinate Parallel Agents via Single GUI Lock**:
   - Only one workflow may drive foreground focus, keyboard, or cursor at a time. Multi-step UI sequences MUST call `acquire_ui_lock` with a distinct `workflow_id`, pass `workflow_id` to `focus_window` / `click_element` / `type_text` / `send_hotkey`, and call `release_ui_lock` with that matching `workflow_id` (or `force=True` when recovering an abandoned lock). Both the lock mutex and damaged lock files fail closed.
3. **Never Blind-Click Coordinates**:
   - Run `list_windows` -> `inspect_ui_tree` to target Accessibility controls by name or role first.
   - Use verified screen coordinates only after capturing a fresh screenshot via `coedit-vision` (`capture_window_and_diff`).
4. **Look -> Act -> Wait -> Verify**:
   - Capture before-state screenshot -> perform one bounded action -> wait briefly -> run `capture_window_and_diff` to confirm the expected screen state change.
5. **Zero-Tamper Rule**:
   - Never bypass license prompts, login screens, UAC/admin dialogs, or modify application executables. Pause and ask the user to complete sign-in or license prompts directly.
