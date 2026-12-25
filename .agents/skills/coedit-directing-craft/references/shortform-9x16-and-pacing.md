# Short-Form 9:16 Pacing, Hooks & Rhythm

## 1. Frame Architecture (`1080x1920`)
- **Vertical Safe Zones**:
  - Top `220px`: Reserve clear of critical text/faces (platform status bar & search).
  - Bottom `460px`: Reserve clear of key captions/logos (account handle, caption box, audio ticker).
  - Right `160px` (lower half): Reserve clear of Like/Comment/Share buttons.
  - Keep primary faces, product hero, and big kinetic captions centered in the middle `55%` vertical band (`y: 350..1380`).

## 2. Retention Rhythm & Viral 8-Beat Story Arc
- **0.0s–1.8s (Pattern Interrupt Hook)**: Start mid-motion or mid-stakes, bold 2–4 word center headline, or crisp audio transient (`-6 to -1 dBTP` safe headroom). Zero fade from black.
- **Cut / Orbit Every 2 Seconds Rule (Story Shorts)**: In 3D stickman & Roblox narrative Shorts (`40–60s`, `150–200` words), never hold a completely static shot past `2.5s`—shift camera orbit/FOV, character pose, cutaway angle, or prop emphasis every `1.5–3s`.
- **8-Beat Viral Story Formula**:
  1. `0–3s` **Impossible Hook** -> 2. `3–7s` **Curiosity Spark** -> 3. `7–15s` **Setup** -> 4. `15–27s` **Escalation/Clues** -> 5. `27–38s` **Pivot/Countdown** -> 6. `38–48s` **Climax** -> 7. `48–54s` **Twist ("You see...")** -> 8. `54–60s` **Kicker/Loop Bookend**.
- **Beat-Locked Micro-Arcs**:
  - **High-Energy Ad / Reel**: `0.6s–1.4s` shot cadence; punch in `108%–115%` scale on emphasis beats.
  - **Story / Showcase**: `1.8s–3.0s` beats; glue transitions cleanly with whoosh/pop Foley + J-cuts (`0.25s` audio lead) and L-cuts (`0.3s` audio trail).
- **Kinetic Captions**: 2–4 words per card (`viral-word-pop`, `bold-9x16`, or `neon-pop` presets in `presets/defaults.json`), word-synced via `transcribe_captions` (`faster-whisper`).

## 3. Ending & Loop
- End cleanly on a crisp hero frame + 1–2s readable CTA, or design the final visual/audio tail to loop smoothly back to frame 0.
