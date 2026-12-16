# Short-Form 9:16 Pacing, Hooks & Rhythm

## 1. Frame Architecture (`1080x1920`)
- **Vertical Safe Zones**:
  - Top `220px`: Reserve clear of critical text/faces (platform status bar & search).
  - Bottom `460px`: Reserve clear of key captions/logos (account handle, caption box, audio ticker).
  - Right `160px` (lower half): Reserve clear of Like/Comment/Share buttons.
  - Keep primary faces, product hero, and big kinetic captions centered in the middle `55%` vertical band (`y: 350..1380`).

## 2. Retention Rhythm
- **0.0s–1.8s (Pattern Interrupt Hook)**: Start mid-motion, sharp visual contrast, bold 3–5 word hook headline, or punchy audio transient (`-6 to -1 dBTP` safe headroom).
- **Beat-Locked Micro-Arcs**:
  - **High-Energy Ad / Reel**: `0.6s–1.4s` shot cadence; punch in `108%–115%` scale on emphasis beats.
  - **Story / Showcase**: `1.8s–3.5s` breathing room for hero shots; use J-cuts (next audio starts `0.25s` early) and L-cuts (previous audio trails `0.3s` into next clip) to glue cuts seamlessly.
- **Kinetic Captions**: 2–4 words per caption card max (`bold-9x16` or `neon-pop` presets in `presets/defaults.json`), word-synced via `transcribe_captions` (`faster-whisper`).

## 3. Ending & Loop
- End cleanly on a crisp hero frame + 1–2s readable CTA, or design the final visual/audio tail to loop smoothly back to frame 0.
