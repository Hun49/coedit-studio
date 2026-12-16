---
name: coedit-media-ffmpeg
description: Precision video, audio beat detection, beat-synced cutting, scalable captions, LUFS ducking, faster-whisper transcription, and FCPXML/OTIO interchange via coedit-media.
---

# CoEdit Media & FFmpeg Production

Use `coedit-media` (`media` MCP) as the deterministic Tier 1 assembly engine.

## Pipeline

1. **Inspect Inputs**: Call `probe_media` on clips/images and `analyze_audio_beats(music_path)` to detect BPM, exact beat onsets, peak energy drop (`peak_drop_sec`), and silence intervals.
2. **Transcribe Speech**: When voice/dialogue is present, call `transcribe_captions` (`faster-whisper`) for word timestamps + `.srt`/`.ass` caption cards.
3. **Assemble Cuts**:
   - For music-driven edits: call `auto_cut_to_beats(...)` to lock clips cleanly to beats & energy drops.
   - For custom timing/Ken Burns photo-to-video: call `trim_concat_and_reframe(...)` (supports arbitrary clip speeds via chained `atempo` filters and enforces even `yuv420p` dimensions).
   - Save a rough cut to `projects/<slug>/preview/` for the mid-way preview checkpoint.
4. **Audio Mix & Ducking**: Call `mix_audio_duck_normalize` (`social-reels` `-14 LUFS`, `ad-punchy` `-12 LUFS`, `web-balanced` `-16 LUFS`). Dialogue is preserved even when `duck_music_below_dialogue=False`.
5. **Color Look & Captions**: Call `apply_captions_and_look` (uses `libass` if compiled or the word-wrapped Pillow concat PNG track on any FFmpeg build).
6. **Pro NLE Handoff**: Call `export_timeline_interchange` with `format="fcpxml"` (FCPXML 1.9) or `format="otio"` (OpenTimelineIO `Timeline.1` JSON) for DaVinci Resolve or Premiere Pro.
