---
name: coedit-adobe-suite
description: Official ExtendScript (.jsx) via Windows COM / macOS AppleScript, ES3-safe Photoshop/AE builders, aerender, SVG export, and UI sync for Photoshop, After Effects, Premiere Pro, and Illustrator.
---

# CoEdit Adobe Creative Cloud Bridge

Automates **Photoshop**, **After Effects**, **Premiere Pro**, and **Illustrator** cleanly via `coedit-adobe` (`adobe` MCP).

## Workflow

1. **Discover**: Call `discover_adobe_apps` to verify installed Adobe products and `aerender`.
2. **Consent**: Obtain user consent (`record_user_consent`) for the target Adobe product before running scripts or focusing windows.
3. **Use ES3-Safe Helpers**:
   - **Photoshop**: Call `photoshop_build_poster` (or write `var`-only ES3 `.jsx` via `run_extendscript` — executed live via Windows COM `Photoshop.Application` or macOS AppleScript).
   - **After Effects**: Call `after_effects_build_comp` -> `render_after_effects_comp` (`aerender`).
   - **Premiere Pro**: Export FCPXML 1.9 from `coedit-media` (`export_timeline_interchange`) and sync import/export UI via `sync_adobe_ui` + `coedit-pc-control`.
   - **Illustrator**: Generate parametric SVGs via `create_illustrator_svg` or run ES3 `.jsx` via `run_extendscript`.
4. **Verify**: Inspect all exported images/videos with `coedit-vision`.
