---
name: coedit-prompt-compiler
description: Compiles plain-language creative requests, clickable intake answers, media probe facts, and curated skill snippets into a lean execution_packet.json so executors skip redundant Q&A and full-repo skill discovery.
---

# CoEdit Prompt Compiler (`execution_packet.json`)

When a project has a locked `projects/<slug>/execution_packet.json`, treat it as the single source of truth for execution.

## Rules
1. **Skip redundant intake:** The brief, platform, mood, length, audio mode, and script have already been confirmed by the user in CoEdit.
2. **Stay focused on curated skills:** Load only the 1–3 skills listed in `packet.skills` unless a real blocker requires another skill.
3. **Follow the delta on revisions:** When `packet.delta` is present, apply only the requested change and preserve approved elements.
4. **Verify via CoEdit Vision:** Run the checks listed in `packet.qaChecks` (`inspect_video_qc`, `inspect_image_metrics`, or `inspect_audio_qc`) before declaring delivery complete.
5. **Respect safety boundaries:** Continue honoring user consent, Single GUI Lock, and local-only workspace containment.
