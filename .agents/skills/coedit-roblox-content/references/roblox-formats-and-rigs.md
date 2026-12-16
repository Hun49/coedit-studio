# Roblox Format Playbooks & Rig Guide

## Short-Form Retention Structure (`9:16`, 15–45s)
1. **0.0s–1.8s (Hook)**: Shocking scenario line + immediate motion/jump/cut + large center-safe bold title. Zero black fade-in.
2. **1.8s–12s (Escalation)**: 1.5s–3s visual changeups—alternate fullscreen gameplay (`1080x1920` crop via `trim_concat_and_reframe`), close-up avatar reaction card (`generate_image_gemini` + subtle push-in), and chat/UI bubble overlays (`render_html_motion_frames`).
3. **Final Beat (Payoff & Loop)**: Punchline twist + sound cut + clean end frame that flows back into beat 1.

## Blender R6 / R15 Avatar Staging
- Export character accessories/meshes as `.obj` + `.mtl` or `.glb` into `projects/<slug>/inputs/`.
- Load with `import_asset_and_frame`, apply high-contrast three-point + colored rim key lights (`stage_product_studio`), and render glossy GFX frames (`render_blender_preview` / `render_blender_final`) for thumbnails or animated `animate_camera_move` trailer shots.

## Thumbnail Contrast Checklist (`16:9`)
- Single hero avatar reaction or dramatic showdown occupying ~45–60% of frame.
- Clear figure-ground contrast (bright rim light against moody/contrasting Roblox environment).
- Short 1–3 word high-impact hook kept away from bottom-right duration timestamp corner.
