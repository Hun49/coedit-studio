# Thumbnails, Posters & Static Image Design

## 1. Visual Hierarchy (3-Second Glance Rule)
1. **One Unmistakable Hero Subject**: Occupies 40%–65% of frame with crisp subject-background separation (rim glow, subtle drop shadow, or blurred backdrop).
2. **Maximum 3–5 Words of Bold Text**: Huge contrast against background (solid pill badge, dark gradient scrim behind white text, or thick outline). Never place tiny paragraph text on thumbnails.
3. **Focal Contrast**: High local contrast and saturation on the hero element; slightly desaturated/darker background behind text.

## 2. Safe Margins & Aspect Ratios
- **YouTube Thumbnail**: `1280x720` or `1920x1080` (`16:9`) — keep bottom-right corner clear of video duration timestamp badge!
- **Social Cover (`9:16` / `4:5`)**: Center important text in middle `60%` so profile grid `1:1` center-crop still reads cleanly!
- **Verification**: Always run `inspect_image_metrics` + visually read the generated PNG to verify typography spacing, zero clipped edges, and clear readability at thumbnail scale.
