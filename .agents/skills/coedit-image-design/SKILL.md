---
name: coedit-image-design
description: High-impact thumbnails, social posters, product graphics, and photo-to-video assets using Pillow, FFmpeg filters, SVG rasterization, Blender, or Photoshop/Illustrator.
---

# CoEdit Image, Thumbnail & Poster Design

Creates crisp `16:9` thumbnails, `9:16` / `4:5` posters, and composited product graphics using deterministic code (`coedit-media` Pillow/FFmpeg, SVG -> PNG, `coedit-blender`, or `coedit-adobe` Photoshop/Illustrator).

## Design Checklist

1. Reference `.agents/skills/coedit-directing-craft/references/image-and-thumbnail-design.md`.
2. **Hierarchy & Readability**:
   - One dominant focal subject (`40%–65%` frame occupancy).
   - 3–5 words max of bold headline text with strong luminance separation (scrim gradient, pill backing, or crisp outline).
   - Keep platform badges/corners clear (YouTube bottom-right duration corner; social profile `1:1` safe center).
3. **Output & Vision Check**:
   - Export PNG/WebP to `projects/<slug>/preview/` for mid-way review -> refine -> final export in `projects/<slug>/outputs/`.
   - Always verify with `coedit-vision` (`inspect_image_metrics`) and visually inspect the image using an image-viewing tool available to the agent.
