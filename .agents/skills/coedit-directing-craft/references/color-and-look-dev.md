# Color Looks, Contrast & Skin-Tone Safety

## 1. Core Look Principles
- **Exposure & Contrast First**: Balance shadows (avoid crushed `0` blacks unless stylized silhouette) and highlights (avoid clipped `255` white skies/specular blowouts) before applying creative tints.
- **Color Harmony**: Limit each scene to 1 dominant mood tone + 1 complementary accent (e.g., teal-cyan shadows + warm amber/neon-pink highlights).
- **Skin-Tone Guard**: If people appear on screen, protect natural warm midtones (`hue ~15-35 deg`); avoid heavy green/blue shifts across faces.
- **Starter Presets (`presets/defaults.json`)**:
  - `warm-cinema`: Golden highlights, cool shadows, soft film contrast.
  - `crisp-clean`: Neutral balanced contrast + subtle sharpening for product clarity.
  - `cyber-contrast`: Deep blacks, rich saturation, cool-blue mid/shadow push.
  - `soft-pastel`: Lifted shadows, gentle saturation for lifestyle/aesthetic visuals.

## 2. Verification
- Inspect extracted frames with `coedit-vision` (`extract_contact_sheet` + `inspect_image_metrics`) across dark, bright, and caption frames to confirm text contrast stays high and faces/products look natural.
