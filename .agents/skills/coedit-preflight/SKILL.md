---
name: coedit-preflight
description: Mandatory startup preflight check before any creative edit or desktop app action. Verifies skills, local binaries, REA setup, required apps for the task, and user consent state.
---

# CoEdit Preflight Protocol

Run this protocol **before** modifying files, rendering media, or touching desktop applications.

## Steps

1. **Run `coedit_preflight_check`** (from `coedit-bootstrap`):
   - Confirms active workspace root, Python/`uv`, Node, `ffmpeg`/`ffprobe`, `faster-whisper`, `rea`, UI lock state (`ui_lock`), platform UI capabilities (`pc_control_mode`), OS Accessibility/Screen Recording status (`os_permissions`), and detected creative apps.
   - Writes `.coedit/preflight.json` so session hooks know preflight completed.
   - Interpret `blocked` as core prerequisites missing (`python`, `ffmpeg`, `ffprobe`) and `ready_with_warnings` as optional tools, Linux UI limitations, or REA CLI health needing attention. Config/CLI readiness does not prove REA MCP tools are attached in the live host session.
2. **Check REA Readiness (when app inspection or macOS UI control is needed)**:
   - Inspect `rea.doctor` and `rea.mcp_registrations` in the preflight output. If REA MCP tools are missing and needed, offer `rea setup --client <client>` with user confirmation or run supported read-only REA CLI commands directly.
3. **Check Task-Specific App Requirements**:
   - Once the Creative Brief is drafted, call `check_task_requirements` with the project's required capabilities (e.g., `["shortform_9x16", "captions", "blender_3d", "capcut_sync"]`).
   - Report to the user in plain language **which apps are already ready** and **which apps are missing or need to be opened/enabled**.
4. **Verify Consent Before App Actions**:
   - Never call `coedit-pc-control` write actions, `sync_with_capcut_ui`, `create_or_update_draft`, `run_extendscript`, `sync_adobe_ui`, `import_and_build_timeline`, `install_official_bridge`, live `run_blender_script`, or `scaffold_and_register_mcp(..., register_everywhere=True)` without first obtaining explicit user consent and calling `record_user_consent`.
5. **Hard Safety Boundary**:
   - Never patch, crack, de-sign, or modify closed-source executables, and never bypass DRM, licenses, or authentication.
