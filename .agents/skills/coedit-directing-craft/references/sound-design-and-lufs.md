# Sound Design, Ducking & LUFS Loudness

## 1. Target Loudness Profiles (`presets/defaults.json`)
- **Social / Reels / TikTok (`social-reels`)**: `-14.0 LUFS` integrated, `-1.0 dBTP` true peak.
- **Punchy Commercial Ad (`ad-punchy`)**: `-12.0 LUFS` integrated, `-1.0 dBTP` true peak.
- **Web / General Showcase (`web-balanced`)**: `-16.0 LUFS` integrated, `-1.5 dBTP` true peak.

## 2. Layering & Ducking
1. **Dialogue / Voiceover (King Layer)**: Target `-14` to `-12 LUFS` local presence; high-pass at `80Hz` to remove rumble.
2. **Music Bed**: Automatically duck `-10dB` to `-14dB` whenever dialogue is active (`sidechaincompress` in `mix_audio_duck_normalize`), releasing smoothly (`250ms–400ms`) during pauses.
3. **Transition SFX**: Subtle whooshes (`-18` to `-14 dBFS`), risers leading into scene drops, and crisp sub-thud impacts on hook/CTA cards.
4. **Silence & Clipping Zero-Tolerance**: Always verify with `inspect_video_qc` (`ebur128`, `silencedetect`) so there is no unintended dead air (`>1.8s` unexpected silence) and zero true-peak clipping (`> -0.2 dBFS`; target `<= -1.0 dBTP`).
