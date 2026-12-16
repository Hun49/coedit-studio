---
name: coedit-blender-studio
description: 3D product staging, cyclorama lighting, Bezier camera moves, asset framing, viewport previews, and rendering via coedit-blender (live bridge addon or headless bpy).
---

# CoEdit Blender 3D Studio

Drive Blender via `coedit-blender` (`blender` MCP), using headless `bpy` CLI for deterministic previews/finals or the consented live bridge (`coedit_blender_bridge.py`) when an interactive Blender window is open.

## Workflow

1. **Discover & Bridge Setup**: Call `discover_blender`. With user consent (`record_user_consent` for `"blender"`), `install_official_bridge("blender")` installs `coedit_blender_bridge.py` and initializes a user-scoped `0600` auth token (`~/.coedit/blender_bridge.token`). Standard studio helpers (`stage_product_studio`, `import_asset_and_frame`, `animate_camera_move`, `render_blender_preview`) use typed authenticated JSON-RPC actions when connected live; arbitrary `exec_bpy` additionally requires `COEDIT_BLENDER_ALLOW_RAW_EXEC=1` and verified consent.
2. **Stage Studio**: Call `stage_product_studio(mood="dark-luxury"|"clean-studio"|"cyber-neon"|"warm-sunset", lens_mm=50, save_blend_path=...)` to generate a version-safe (Blender 3.6–4.x `AgX`/`Filmic`) studio cyclorama + 3-point/rim lights + tracked camera.
3. **Import & Auto-Frame**: Call `import_asset_and_frame` for `.glb`/`.gltf`/`.obj`/`.fbx`/`.stl` assets so scale and ground contact fit cleanly.
4. **Direct Camera Motion**: Call `animate_camera_move` (`orbit`, `push_in`, `crane_rise`, `hero_reveal`) for smooth Bezier keyframes.
5. **Mid-Way Preview Gate & Final Render**: Call `render_blender_preview` (`prefer_live=False` headless default; pass `prefer_live=True` with `"blender"` consent for live viewport) into `projects/<slug>/preview/`. Verify via `coedit-vision` (`inspect_image_metrics`), get user confirmation, then call `render_blender_final`.
