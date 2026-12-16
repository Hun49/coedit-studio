# Cinematography, Camera & 3D Lighting

## 1. Shot Scale Grammar
- **Establishing / Hero Wide**: Show environment and silhouette; establish lighting mood.
- **Medium / Product Feature**: Clean 3/4 angle (`35mm–50mm` equivalent), isolate subject from background.
- **Macro / Detail Insert**: Tight `85mm–100mm` compression on textures, stitching, water drops, reflections, or dials.

## 2. Camera Motion Rules
- Prefer **motivated single-axis or smooth arc moves** (slow push-in, gentle orbital reveal, vertical crane rise) over chaotic multi-axis wiggle.
- Always apply smooth ease-in/ease-out (Bezier interpolation) on keyframed camera & object motion unless deliberately doing a hard crash-zoom punch.

## 3. Studio & Mood Lighting (Blender / 3D)
- **Key Light**: Soft large area light ~35–45 degrees off-axis, slightly above horizon; drives primary shadows and form.
- **Rim / Edge Light**: Higher-intensity narrow light behind subject (`135–160` deg) to carve a crisp silhouette off dark backgrounds.
- **Fill / Bounce**: Subtle (`15%–30%` of key) cool or complementary fill so shadow detail isn't crushed black.
- **Product Gloss / Reflections**: Use softbox gradient planes or HDRI reflections so metallic/glass edges catch clean specular highlights.
- **Mandatory Viewport Check**: Always render a fast low-sample workbench/EEVEE preview PNG first and inspect framing + clipping with `coedit-vision` before expensive Cycles renders.
