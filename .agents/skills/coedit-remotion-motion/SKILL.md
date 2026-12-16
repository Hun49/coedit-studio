---
name: coedit-remotion-motion
description: Deterministic React/Remotion 9:16 kinetic typography, ad cards, and synced captions built from CoEdit's ready-to-render templates/remotion-studio/ starter.
---

# CoEdit Remotion Motion Graphics

Use `templates/remotion-studio/` instead of scaffolding from interactive CLI prompts.

## Workflow

1. Copy `templates/remotion-studio/` into `projects/<slug>/remotion/` and install the template dependencies once.
2. Copy `src/props.example.json` to `src/props.json` and customize it. The CLI props override the defaults registered in `src/Root.tsx`.
3. Render a low-cost MP4 preview to `../preview/` so the user can review timing and motion, not only a still frame:
   `npx remotion render src/index.ts HookAd9x16 ../preview/motion-preview.mp4 --props=./src/props.json --scale=0.5`
4. Inspect the preview with `coedit-vision`, show it to the user, and wait for approval before rendering the final MP4:
   `npx remotion render src/index.ts HookAd9x16 ../outputs/motion_9x16.mp4 --props=./src/props.json`
5. Verify final output with `extract_cut_frames` and `inspect_video_qc`, passing the requested target aspect (for example `expected_aspect="9:16"`). For an image-only composition, use `inspect_image_metrics` instead.
