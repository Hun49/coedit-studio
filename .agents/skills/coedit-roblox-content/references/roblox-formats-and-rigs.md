# Roblox Format Playbooks & Rig Guide

## Viral 8-Beat Story Retention Formula (`9:16`, 40–60s, ~150–200 words)
1. **Beat 1 (`0:00–0:03`) — Impossible Hook**: Start mid-action/stakes with a pattern break + bold 2–4 word center hook. Zero fade from black.
2. **Beat 2 (`0:03–0:07`) — Curiosity Spark**: Drop the bizarre quirk or immediate reaction shot (`1.5–2s` cut).
3. **Beat 3 (`0:07–0:15`) — The Calm / Setup**: Briefly anchor the Roblox world, rule, or character dilemma.
4. **Beat 4 (`0:15–0:27`) — Escalation / Clues**: Swap between `1080x1920` gameplay (`trim_concat_and_reframe`), close-up R6/R15 reaction renders (`generate_image_gemini` / Blender), and chat bubbles every `2s`.
5. **Beat 5 (`0:27–0:38`) — Pivot / Count**: Structure rising momentum ("Step 1... Step 2... Until this happened").
6. **Beat 6 (`0:38–0:48`) — Climax**: High-impact sound transient + dynamic camera orbit / push-in reveal.
7. **Beat 7 (`0:48–0:54`) — The "You See..." Reframe**: Explain the hidden reason behind Beat 1's shock.
8. **Beat 8 (`0:54–0:60`) — Kicker & Seamless Loop**: Phrase final line so Beat 8 flows directly back into Beat 1's opening clause.

## Blender R6 / R15 Avatar Staging & 3D Sets
- Export character rigs/accessories as `.obj` + `.mtl` or `.glb` into `projects/<slug>/inputs/` (or generate live sets inside Roblox Studio via `StudioMCP` / `@chrrxs/robloxstudio-mcp`).
- Load into Blender with `import_asset_and_frame`, apply high-contrast three-point + colored rim key lights (`stage_product_studio`), inspect orientation/contacts via `blender-motion-state-inspection`, and render glossy GFX frames (`render_blender_preview` / `render_blender_final`) or continuous `animate_camera_move` orbits (`cut every 2s`).

## Audio, Captions & Thumbnail Checklist (`16:9` / `9:16`)
- **Voiceover & SFX**: Crisp narrator (`-14 LUFS`, quiet ducked bed at `-22 dB`) + mandatory `whoosh`, `pop`, footstep, and block-thud transitions.
- **Word-Pop Captions**: Centered bold text (`viral-word-pop` or `bold-9x16`) inside `9:16` safe zone (`y: 350..1380`), highlighting action verbs.
- **Thumbnails (`16:9`)**: Single hero R6/R15 dramatic face/action occupying ~45–60% of frame, rim light contrast, `1–3` words clear of the bottom-right timer.
