---
name: coedit-capcut-bridge
description: Synchronized CapCut Desktop workflow combining local project draft JSON editing (coedit-capcut) with consented UI Automation + Vision QA (coedit-pc-control + coedit-vision), plus coedit-media fallback.
---

# CoEdit Synchronized CapCut Workflow

CapCut Desktop has no official external scripting API. CoEdit bridges CapCut safely by **synchronizing local project draft operations (`coedit-capcut`) with live Desktop UI control (`coedit-pc-control`) and screenshot verification (`coedit-vision`)**—never modifying or patching CapCut executables.

> **Mode Boundary:** Use **this skill** when CoEdit prepares drafts and drives CapCut Desktop automatically. Use the community `capcut` skill *only* for human-led editing advice/checklists (never combine both modes on the same task).

## Synchronized Execution Steps

1. **Discover & Check Draft Format (`discover_capcut_install` + `inspect_capcut_draft`)**:
   - Locate CapCut Desktop executable and local draft directory (`%LOCALAPPDATA%\CapCut\User Data\Projects\com.lveditor.draft\` on Windows; `~/Movies/CapCut/User Data/Projects/com.lveditor.draft/` on macOS).
   - Verify whether drafts on the installed version use readable plaintext JSON (`draft_content.json` / `draft_info.json` / `draft_meta_info.json`).
   - If deeper read-only schema/UI discovery is needed, run REA CLI or MCP commands (`rea inspect-artifact`, `rea observe-native-ui`) when available; otherwise rely on `inspect_capcut_draft` and `inspect_ui_tree`.
2. **Consent Gate Before Modifying Drafts or UI**:
   - Confirm explicit user consent via `record_user_consent` (`app_name: "capcut"`).
3. **Sync Mode A — Plaintext Draft JSON + Live UI Refresh & Export**:
   - Call `create_or_update_draft` to build or update the draft timeline, media segments, cuts, and text tracks (requires non-empty `clips`; backs up existing drafts automatically under `.coedit/backups/capcut/`).
   - Call `sync_with_capcut_ui` for the GUI step. It acquires the cooperative Single GUI Lock (`ui_lock`), optionally launches CapCut if closed, focuses it, runs the requested action (`focus_and_capture`, `inspect_tree`, `open_project_card`, `click_button`, `send_hotkey`, `trigger_export`), and verifies before/after screenshots.
   - For `trigger_export`, provide a valid `export_dir`; CoEdit monitors for newly finished `.mp4` or `.mov` exports. Require `ok=true` and verify `exported_file`. CapCut is left open intentionally.
4. **Sync Mode B — Encrypted/Unsupported Draft Schema Fallback**:
   - If CapCut encrypts `draft_content.json` on the installed build: assemble precision cuts, captions, and audio mixing in `coedit-media` (`ffmpeg`), or drive CapCut GUI import/export strictly via consented `coedit-pc-control` + `coedit-vision` before/after verification.
5. **Final QA**:
   - Always inspect the final exported CapCut video with `coedit-vision` (`extract_contact_sheet` + `inspect_video_qc`).
