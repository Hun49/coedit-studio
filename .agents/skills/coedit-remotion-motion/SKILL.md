---
name: coedit-remotion-motion
description: Deterministic React/Remotion 9:16 kinetic typography, ad cards, and synced captions built from CoEdit's ready-to-render templates/remotion-studio/ starter.
---

# CoEdit Remotion Motion Graphics

Use `templates/remotion-studio/` instead of scaffolding from interactive CLI prompts.

## Workflow

1. Copy only source files (`templates/remotion-studio/src`, `package.json`, `tsconfig.json`) into `projects/<slug>/remotion/`. Do **not** run `npm install` per project — reuse the shared dependency cache cleanly:
   - Check `~/.coedit/tools/remotion-studio/node_modules` or `templates/remotion-studio/node_modules` first; only install once in the shared cache if neither exists, and run Remotion with `NODE_PATH` (or shared `node_modules`) pointing at the cached `@remotion/cli`.
2. Copy `src/props.example.json` to `src/props.json` and customize it. The CLI props override the defaults registered in `src/Root.tsx`.
3. Render a fast draft MP4 preview to `../preview/` so the user can review timing and motion quickly:
   `npx remotion render src/index.ts HookAd9x16 ../preview/motion-preview.mp4 --props=./src/props.json --scale=0.5 --image-format=jpeg --concurrency=auto`
4. Inspect the preview with `coedit-vision`, show it to the user, and wait for approval before rendering the full-quality final MP4:
   `npx remotion render src/index.ts HookAd9x16 ../outputs/motion_9x16.mp4 --props=./src/props.json --concurrency=auto`
5. Verify final output with `extract_cut_frames` and `inspect_video_qc`, passing the requested target aspect (for example `expected_aspect="9:16"`). For an image-only composition, use `inspect_image_metrics` instead.
