# CoEdit Studio Plugin Rules

1. Always run `coedit_preflight_check` before any creative edit or app automation, and honor `status: "blocked"` when core tools are missing.
2. When prompts are imaginative or underspecified, follow `.agents/skills/coedit-vision-director/SKILL.md` to clarify the Creative Brief in plain language and run `check_task_requirements` to report required apps.
3. Obtain explicit user consent (`record_user_consent`) before controlling desktop windows (`coedit-pc-control`), editing CapCut draft folders (`coedit-capcut`), running live Blender scripts (`prefer_live=True`), running Adobe ExtendScript (`coedit-adobe`), modifying Resolve timelines (`coedit-resolve`), installing official bridges, or registering new local MCP servers.
4. Coordinate concurrent UI actions through `.coedit/ui_lock.json` (`acquire_ui_lock` / `release_ui_lock`), and strictly adhere to the sanctioned-only policy: never crack, patch, or modify signed binaries or bypass licenses/DRM.
5. Produce real preview artifacts under `projects/<slug>/preview/` for user approval before final renders, and verify final outputs via `coedit-vision` before marking `qa_verified`.
