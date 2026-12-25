#!/usr/bin/env python3
"""
Generate large-scale (up to 200K+), high-diversity CoEdit Brain 2.1 datasets.

Trains and benchmarks all 5 CoEdit Brain capabilities:
1. route     — intent classification, implicit skill/tool inference (all 60 skills), Turn-2 follow-ups,
               consent/app awareness, and dynamic interactive back-and-forth UI cards (`card`)
2. plan      — creative reasoning, hook/script beats, execution route, starter template recipes,
               and validated multi-tool MCP call chains (`tool_calls`)
3. tool_call — step-by-step tool invocation with AST-verified MCP parameter names, consent gates,
               preview-first sizing, Vision QA verification, and QA/error recovery
4. think     — live Two-Tier UI narration (`pulse` + detailed `steps` & `why`)
5. reply     — strict agent_json grounding, plain-English error diagnosis, and clickable recovery/next cards

Guarantees zero `(task, input)` SHA-256 overlap between --train-out and --heldout-out.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import random
from pathlib import Path

SCHEMA_PATH = Path(__file__).resolve().parent / "schema.json"

TYPO_MAP = {
    "video": ["vid", "vidio", "vdo", "clip", "footage", "mov"],
    "tiktok": ["tktok", "tiktk", "tt", "tok", "tiktok"],
    "youtube": ["yt", "youtub", "youtbe", "u2b", "youtube"],
    "shorts": ["shrots", "short", "yt shorts", "shorts"],
    "reels": ["reel", "ig reels", "insta reels", "reels"],
    "thumbnail": ["thubnail", "thumb", "tn", "tmbnl", "cover art"],
    "captions": ["captins", "caps", "subs", "subtitls", "txt"],
    "blender": ["blnder", "blendr", "3d app", "blender"],
    "vertical": ["vertcal", "portrait", "9:16", "phone size"],
    "make": ["mak", "mk", "do", "build", "create", "prep"],
    "please": ["pls", "plz", "bro", "kanka", ""],
    "cool": ["fire", "sick", "clean", "nice", "dope", "crisp"],
    "darker": ["drkr", "more dark", "moodier", "noir"],
    "faster": ["fstr", "quicker", "snappier", "rapid"],
    "animation": ["anim", "animtion", "anm"],
    "photoshop": ["ps", "photoshp", "phtoshop", "photoshop"],
    "capcut": ["cap cut", "capct", "ccut", "capcut"],
    "resolve": ["davinci", "davnci", "resolve"],
    "audio": ["sound", "mic", "voice", "audi"],
    "banner": ["bannr", "header", "channel art", "banner"],
}

TOPICS = [
    ("LAUNCH DAY", "app launch teaser", "kinetic-dark"),
    ("10X FASTER", "speed metric reveal", "warm-gold"),
    ("STOP SCROLLING", "creator hook opener", "neon-launch"),
    ("NEVER DO THIS", "mistake breakdown", "kinetic-dark"),
    ("STUDIO V2", "channel rebrand", "clean-editorial"),
    ("ZERO TO PRO", "editing tutorial", "warm-gold"),
    ("SECRET WORKFLOW", "productivity hacks", "kinetic-dark"),
    ("99% ACCURACY", "AI benchmark demo", "neon-launch"),
    ("GAMING HIGHLIGHTS", "fps montage", "kinetic-dark"),
    ("PODCAST EPISODE", "founder interview clip", "clean-editorial"),
    ("COFFEE POUR", "espresso commercial", "warm-gold"),
    ("FITNESS RESET", "30-day transformation", "neon-launch"),
    ("NIGHT DRIVE", "cyberpunk street scene", "kinetic-dark"),
    ("PRODUCT DROP", "sneaker studio reveal", "warm-gold"),
    ("MUSIC RECAP", "live concert highlights", "neon-launch"),
    ("SOLAR EXPLAINER", "how solar panels work", "clean-editorial"),
    ("BUILD IN PUBLIC", "indie app milestone", "warm-gold"),
    ("ROBLOX OBBY", "speedrun challenge", "neon-launch"),
]

RAW_FILENAMES = [
    "raw_clip", "cam_01", "screen_rec", "vlog_cut", "gameplay", "interview",
    "unboxing", "demo_shot", "podcast_ep", "broll_city", "workout_take", "kitchen_clip",
]
AUDIO_NAMES = ["phonk_beat", "lofi_groove", "hype_trap", "ambient_bed", "synth_pulse", "voice_track"]
MESH_NAMES = ["product", "headphones", "bottle", "sneaker", "watch", "camera", "speaker"]
IMAGE_NAMES = ["face_react", "founder_portrait", "product_hero", "setup_desk", "car_shot", "studio_mic"]
CARD_MOODS = ["hype", "cinematic", "clean", "dark", "funny"]

DYNAMIC_CARDS = {
    "video_vague": {
        "title": "Quick Video Setup",
        "fields": [
            {
                "id": "platform",
                "label": "Where are you posting this?",
                "kind": "chips",
                "options": [
                    {"value": "tiktok", "label": "TikTok / Reels 9:16"},
                    {"value": "youtube", "label": "YouTube 16:9"},
                    {"value": "square", "label": "Square 1:1"},
                    {"value": "poster", "label": "Poster / Feed 4:5"},
                ],
            },
            {
                "id": "audioMode",
                "label": "Audio style?",
                "kind": "chips",
                "options": [
                    {"value": "keep", "label": "Keep clip sound"},
                    {"value": "beat_sync", "label": "Sync to music beats"},
                    {"value": "voiceover", "label": "Add AI voiceover"},
                    {"value": "captions_only", "label": "Punchy captions"},
                ],
            },
        ],
    },
    "design_vague": {
        "title": "Design Card Choices",
        "fields": [
            {
                "id": "format",
                "label": "What format should we build?",
                "kind": "chips",
                "options": [
                    {"value": "thumbnail_16x9", "label": "YouTube Thumbnail (16:9)"},
                    {"value": "banner_16x9", "label": "Channel Banner (2560x1440)"},
                    {"value": "poster_4x5", "label": "Promo Poster (4:5)"},
                    {"value": "carousel", "label": "Multi-Slide Carousel"},
                ],
            },
            {
                "id": "headline",
                "label": "Main headline text (2-4 words)",
                "kind": "text",
                "options": [],
            },
            {
                "id": "theme",
                "label": "Color vibe",
                "kind": "chips",
                "options": [
                    {"value": "kinetic-dark", "label": "Bold Dark"},
                    {"value": "warm-gold", "label": "Warm Gold"},
                    {"value": "clean-editorial", "label": "Clean White"},
                    {"value": "neon-launch", "label": "High Contrast Neon"},
                ],
            },
        ],
    },
    "three_d_vague": {
        "title": "3D Studio Setup",
        "fields": [
            {
                "id": "move_type",
                "label": "Camera motion",
                "kind": "chips",
                "options": [
                    {"value": "orbit", "label": "360 Turntable Orbit"},
                    {"value": "push_in", "label": "Smooth Push-In"},
                    {"value": "reveal", "label": "Low-Angle Reveal"},
                ],
            },
            {
                "id": "lighting",
                "label": "Studio backdrop lighting",
                "kind": "chips",
                "options": [
                    {"value": "dark_rim", "label": "Dark Rim Cyclorama"},
                    {"value": "white_minimal", "label": "Clean White Studio"},
                    {"value": "warm_gold", "label": "Warm Sunset Gold"},
                ],
            },
        ],
    },
    "animation_vague": {
        "title": "Animation Direction",
        "fields": [
            {
                "id": "style",
                "label": "Pick an animation style",
                "kind": "chips",
                "options": [
                    {"value": "stickman_whiteboard", "label": "Stickman Whiteboard"},
                    {"value": "stickman_dark", "label": "Dark Stickman Action"},
                    {"value": "motion_card", "label": "Clean Motion Typography"},
                    {"value": "roblox_shorts", "label": "Roblox Avatar Trailer"},
                ],
            },
            {
                "id": "narration",
                "label": "Voiceover & captions",
                "kind": "chips",
                "options": [
                    {"value": "tts_and_sfx", "label": "AI Voice + SFX"},
                    {"value": "captions_only", "label": "Captions + Music"},
                ],
            },
        ],
    },
}


def inject_noise(rng: random.Random, text: str, level: float = 0.55) -> str:
    words = text.split()
    out = []
    for w in words:
        lw = w.lower()
        if lw in TYPO_MAP and rng.random() < level:
            repl = rng.choice(TYPO_MAP[lw])
            if repl:
                out.append(repl)
            continue
        if len(w) > 5 and rng.random() < level * 0.18:
            idx = rng.randint(1, len(w) - 2)
            w = w[:idx] + w[idx + 1 :] if rng.random() < 0.5 else w[:idx] + w[idx + 1] + w[idx] + w[idx + 2 :]
        out.append(w)
    res = " ".join(out).strip() or text
    if rng.random() < level * 0.4:
        prefix = rng.choice(["yo ", "bro ", "hey ", "quick ", "pls ", "kanka ", ""])
        suffix = rng.choice([" pls", " asap", " ?", "!!", " fast", " thx", ""])
        res = f"{prefix}{res}{suffix}".strip()
    return res


def canonical_key(rec: dict) -> str:
    payload = json.dumps({"task": rec["task"], "input": rec["input"]}, sort_keys=True, ensure_ascii=False)
    return hashlib.sha256(payload.encode("utf-8")).hexdigest()


def pick_slug(rng: random.Random, base: str, heldout_mode: bool) -> str:
    num = rng.randint(100, 999) if heldout_mode else rng.randint(1000, 99999)
    return f"{base}-{num}"


def gen_route(rng: random.Random, heldout_mode: bool) -> dict:
    headline, topic_desc, preset = rng.choice(TOPICS)
    mood = rng.choice(CARD_MOODS)
    noise = 0.72 if heldout_mode else 0.52
    fn_vid = f"inputs/{rng.choice(RAW_FILENAMES)}_{rng.randint(1,99)}.{rng.choice(['mp4','mov','mkv'])}"
    fn_aud = f"inputs/{rng.choice(AUDIO_NAMES)}.{rng.choice(['wav','mp3'])}"
    fn_img = f"inputs/{rng.choice(IMAGE_NAMES)}.{rng.choice(['png','jpg'])}"
    fn_glb = f"inputs/{rng.choice(MESH_NAMES)}.{rng.choice(['glb','fbx','obj'])}"
    dur = rng.choice([12, 18, 25, 34, 48, 65, 95, 140])
    w, h = rng.choice([(1920, 1080), (3840, 2160), (1280, 720), (1080, 1920)])

    bucket = rng.choices(
        [
            "video_vertical", "video_landscape", "beat_montage", "podcast_clip",
            "motion_card", "ai_video", "ai_voice_music", "image_thumb", "banner_poster",
            "brand_carousel", "three_d", "stickman", "roblox", "capcut", "adobe_ps_ae_ai",
            "resolve", "browser_design", "steer", "ask_vague", "turn2_followup", "handoff_raw",
        ],
        weights=[10, 5, 6, 6, 9, 6, 4, 8, 6, 4, 7, 5, 4, 5, 6, 4, 3, 7, 10, 7, 6],
        k=1,
    )[0]

    installed = ["ffmpeg"]
    if rng.random() < 0.85:
        installed.append("blender")
    if rng.random() < 0.8:
        installed.append("capcut")
    if rng.random() < 0.65:
        installed.append(rng.choice(["photoshop", "after_effects", "davinci_resolve", "illustrator"]))

    if bucket == "video_vertical":
        prompt = inject_noise(rng, rng.choice([
            f"make this video vertical for tiktok with {mood} captions about {topic_desc}",
            f"trim first {rng.randint(5,20)} sec and reframe to youtube shorts vertical",
            f"clipimi dikey 9:16 yap alt yazi ekle {topic_desc}",
            f"hazlo vertical para reels con subtitulos {mood}",
        ]), noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": dur, "width": w, "height": h, "hasAudio": True}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent", "workflow": "video_edit", "skills": ["coedit-media-ffmpeg", "coedit-directing-craft", "coedit-visual-qa"], "tools": ["probe_media", "trim_concat_and_reframe", "apply_captions_and_look", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Inspect {fn_vid}, reframe to 9:16 vertical (1080x1920), apply {mood} pacing + safe-zone captions, render preview MP4, and verify Vision QA."},
        }

    if bucket == "video_landscape":
        prompt = inject_noise(rng, f"clean 16:9 youtube highlight edit normalize audio for {topic_desc} {dur}s", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": dur, "width": w, "height": h, "hasAudio": True}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent", "workflow": "video_edit", "skills": ["coedit-media-ffmpeg", "coedit-directing-craft", "coedit-visual-qa"], "tools": ["probe_media", "trim_concat_and_reframe", "mix_audio_duck_normalize", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Cut 16:9 widescreen edit (1920x1080) from {fn_vid}, normalize speech/music cleanly, verify preview MP4, and run Vision QA."},
        }

    if bucket == "beat_montage":
        cuts = rng.choice([1, 2, 4])
        target_s = rng.choice([12, 15, 24, 30])
        prompt = inject_noise(rng, f"sync cuts to the beat of this music track {target_s}s tiktok montage {topic_desc}", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": dur, "width": w, "height": h, "hasAudio": False}, {"relPath": fn_aud, "kind": "audio", "durationSec": 45}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent", "workflow": "video_edit", "skills": ["coedit-media-ffmpeg", "ai-music-and-sound", "coedit-visual-qa"], "tools": ["analyze_audio_beats", "auto_cut_to_beats", "mix_audio_duck_normalize", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Analyze beats on {fn_aud}, auto-cut {fn_vid} every {cuts} beat(s) into {target_s}s 9:16 edit, normalize audio, and run Vision QA."},
        }

    if bucket == "podcast_clip":
        prompt = inject_noise(rng, f"turn this podcast clip into viral shorts with transcribed subtitles about {topic_desc}", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": dur, "width": 1920, "height": 1080, "hasAudio": True}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent", "workflow": "video_edit", "skills": ["captions-and-clipping", "short-form-video-script", "coedit-media-ffmpeg"], "tools": ["transcribe_captions", "trim_concat_and_reframe", "apply_captions_and_look", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Transcribe {fn_vid}, extract strongest hook segment, reframe to 9:16 vertical, burn legible captions in safe zone, and verify Vision/Audio QA."},
        }

    if bucket == "motion_card":
        tpl_id = rng.choice(["launch_card_9x16", "chapter_reel_9x16", "stat_callout_9x16"])
        style_hint = "stat reveal metric" if tpl_id == "stat_callout_9x16" else "chapter takeaways" if tpl_id == "chapter_reel_9x16" else "product launch card"
        prompt = inject_noise(rng, f"make a {mood} 9:16 {style_hint} motion reel saying {headline} for tiktok", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "run_preset_recipe", "workflow": "motion_graphics", "skills": ["coedit-motion-graphics", "coedit-remotion-motion", "coedit-visual-qa"], "tools": ["render_html_motion_frames", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": tpl_id, "preset_id": preset, "agent_brief": f"Populate CoEdit motion template {tpl_id} with preset {preset} and headline '{headline}', render fast 540x960 preview first, and run Vision QA."},
        }

    if bucket == "ai_video":
        aspect_str = rng.choice(["9:16 vertical", "16:9 widescreen"])
        prompt = inject_noise(rng, f"generate an ai video scene about {topic_desc} in {aspect_str} using veo with narration", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent", "workflow": "ai_video", "skills": ["coedit-genai-media", "veo-3", "coedit-visual-qa"], "tools": ["genai_status", "generate_video_gemini", "generate_speech_gemini", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Check Gemini readiness, generate {aspect_str} AI video scene(s) + optional Gemini TTS voiceover for {topic_desc}, verify preview first, and run Vision QA."},
        }

    if bucket == "ai_voice_music":
        prompt = inject_noise(rng, f"add calm ai voiceover narration and background music mix to my video about {topic_desc}", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": dur}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent", "workflow": "ai_video", "skills": ["ai-voiceover", "ai-music-and-sound", "coedit-media-ffmpeg"], "tools": ["generate_speech_gemini", "mix_audio_duck_normalize", "inspect_audio_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Generate clean Gemini TTS narration, duck/normalize music bed cleanly underneath speech on {fn_vid}, and verify inspect_audio_qc."},
        }

    if bucket == "image_thumb":
        prompt = inject_noise(rng, f"youtube thumbnail bold text {headline} high contrast for {topic_desc}", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_img, "kind": "image", "width": 1600, "height": 900}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "run_preset_recipe", "workflow": "image_thumbnail", "skills": ["thumbnail-design", "coedit-image-design", "coedit-visual-qa"], "tools": ["create_thumbnail_or_poster", "inspect_image_metrics"], "clarify_question": None, "choices": [], "card": None, "template_id": "promo_card_square_portrait", "preset_id": preset, "agent_brief": f"Create high-contrast 16:9 YouTube thumbnail (1280x720) with headline '{headline}' over {fn_img}, and run inspect_image_metrics QA."},
        }

    if bucket == "banner_poster":
        is_banner = rng.random() < 0.55
        tpl_id = "youtube_banner_16x9" if is_banner else "promo_card_square_portrait"
        kind_str = "youtube channel banner dark sleek centered" if is_banner else "instagram 4:5 promo poster card editorial"
        prompt = inject_noise(rng, f"design {kind_str} saying {headline} for {topic_desc}", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "run_preset_recipe", "workflow": "image_thumbnail", "skills": ["banner-design", "design-system", "coedit-visual-qa"], "tools": ["create_thumbnail_or_poster", "render_html_motion_frames", "inspect_image_metrics"], "clarify_question": None, "choices": [], "card": None, "template_id": tpl_id, "preset_id": preset, "agent_brief": f"Populate {tpl_id} with preset {preset} and safe-zone headline '{headline}', export PNG, and run inspect_image_metrics QA."},
        }

    if bucket == "brand_carousel":
        prompt = inject_noise(rng, f"write and design a 5-slide instagram carousel post with bold cover hook about {topic_desc}", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent", "workflow": "image_thumbnail", "skills": ["carousel-writer", "hook-writer", "coedit-ui-graphic-design"], "tools": ["generate_image_gemini", "create_thumbnail_or_poster", "inspect_image_metrics"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Write swipe-worthy 5-slide carousel copy with strong cover hook, generate consistent visuals for {topic_desc}, and verify image QA."},
        }

    if bucket == "three_d":
        has_blender = "blender" in installed
        move = rng.choice(["orbit turntable", "smooth push in", "cyclorama showcase"])
        prompt = inject_noise(rng, f"blender 3d {move} around my {topic_desc} model {mood} lighting", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_glb, "kind": "other"}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent" if has_blender else "ask_user", "workflow": "three_d", "skills": ["coedit-blender-studio", "coedit-directing-craft", "coedit-visual-qa"], "tools": ["discover_blender", "stage_and_render_preview", "render_blender_preview", "inspect_image_metrics"] if has_blender else ["discover_blender", "check_task_requirements"], "clarify_question": None if has_blender else "Blender isn't detected yet — link Blender in Settings or render as a 2D motion card instead?", "choices": [] if has_blender else ["Use 2D Motion Card", "Link Blender in Settings", "Generate AI 3D Image"], "card": None if has_blender else DYNAMIC_CARDS["three_d_vague"], "template_id": None, "preset_id": None, "agent_brief": "" if not has_blender else f"Discover Blender, import {fn_glb}, stage {mood} cyclorama lighting + {move}, render fast preview before final samples, and verify QA."},
        }

    if bucket == "stickman":
        prompt = inject_noise(rng, f"make a 9:16 stickman whiteboard explainer animation about {topic_desc} with voiceover", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent", "workflow": "animation_edit", "skills": ["coedit-stickman-studio", "ai-voiceover", "coedit-visual-qa"], "tools": ["generate_speech_gemini", "render_html_motion_frames", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Script and render deterministic 60fps 9:16 stickman animation for {topic_desc}, sync Gemini TTS narration, verify preview first, and run Vision QA."},
        }

    if bucket == "roblox":
        prompt = inject_noise(rng, f"turn my roblox obby footage into vertical yt shorts trailer with title {headline}", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": dur}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "dispatch_agent", "workflow": "animation_edit", "skills": ["coedit-roblox-content", "coedit-directing-craft", "coedit-visual-qa"], "tools": ["generate_speech_gemini", "trim_concat_and_reframe", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Cut Roblox gameplay trailer from {fn_vid} at 9:16 with hyped hook title '{headline}', fast pacing, preview first, and Vision QA."},
        }

    if bucket == "capcut":
        prompt = inject_noise(rng, f"send this {topic_desc} timeline into capcut desktop draft and auto caption", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": dur}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "control_app", "workflow": "pc_app_control", "skills": ["coedit-capcut-bridge", "capcut", "coedit-pc-control"], "tools": ["discover_capcut_install", "get_consent_status", "create_or_update_draft", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Verify CapCut availability and user consent under Single GUI Lock first, write draft JSON cleanly for {fn_vid}, and verify exported MP4 via Vision QA."},
        }

    if bucket == "adobe_ps_ae_ai":
        app_choice = rng.choice(["photoshop poster", "after effects title comp", "illustrator clean svg logo"])
        tool = "photoshop_build_poster" if "photoshop" in app_choice else "after_effects_build_comp" if "after effects" in app_choice else "create_illustrator_svg"
        prompt = inject_noise(rng, f"build {app_choice} for {topic_desc} saying {headline} and export", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "control_app", "workflow": "pc_app_control", "skills": ["coedit-adobe-suite", "coedit-ui-graphic-design", "coedit-pc-control"], "tools": ["discover_adobe_apps", "get_consent_status", tool, "inspect_image_metrics"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Check Adobe app installation and user consent first, build clean '{headline}' asset via {tool}, and verify outputs with Vision QA."},
        }

    if bucket == "resolve":
        prompt = inject_noise(rng, f"open clips in davinci resolve timeline for {mood} color grade export", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": dur}], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "control_app", "workflow": "pc_app_control", "skills": ["davinci-resolve", "coedit-directing-craft", "coedit-visual-qa"], "tools": ["discover_resolve", "get_consent_status", "import_and_build_timeline", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Verify DaVinci Resolve and user consent first, import {fn_vid} cleanly into timeline, verify preview/grade, and run Vision QA."},
        }

    if bucket == "browser_design":
        prompt = inject_noise(rng, f"open figma canvas in browser and prep hero art for {topic_desc}", noise)
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "control_app", "workflow": "pc_app_control", "skills": ["coedit-browser-control", "coedit-ui-graphic-design", "chrome-devtools"], "tools": ["inspect_browser_capabilities", "get_consent_status", "inspect_image_metrics"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Inspect available browser automation bridge (chrome-devtools / playwright-cli), pause on login/CAPTCHA gates cleanly, and verify exported visual."},
        }

    if bucket == "steer":
        tweak = rng.choice([
            "make the hook punchier and darker look",
            "captions are too tiny make bold yellow",
            "cut it shorter to 15s and fix contrast",
            "daha hizli kes pls baslangici guclu olsun",
            "switch background color to warm gold",
        ])
        return {
            "task": "route",
            "input": {"state_card": {"goal": f"Edit for {topic_desc}", "locked": {"aspect": "9:16", "workflow": "video_edit"}, "open_question": None}, "media": [{"relPath": f"preview/{rng.choice(RAW_FILENAMES)}_draft.mp4", "kind": "video", "durationSec": 24}], "installed_apps": installed, "user_msg": inject_noise(rng, tweak, noise)},
            "output": {"action": "steer_agent", "workflow": "video_edit", "skills": ["coedit-media-ffmpeg", "coedit-visual-qa"], "tools": ["apply_captions_and_look", "inspect_video_qc"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Apply live adjustment on existing draft under working/ maintaining 9:16 framing, re-render preview, and verify Vision QA: {tweak}"},
        }

    if bucket == "ask_vague":
        vague_kind = rng.choice(["video_vague", "design_vague", "three_d_vague", "animation_vague"])
        filler = rng.choice(["for my brand", "for next week", "for social", "about " + topic_desc, "clean look", "quick idea", f"take {rng.randint(1,999)}"])
        if vague_kind == "design_vague":
            prompt = inject_noise(rng, rng.choice([f"make a graphic {filler}", f"need a cover image {filler}", f"design sth clean for my channel {filler}", f"visual post pls {filler}"]), noise)
            q = "Which design format should we create, and what headline text should go on it?"
            ch = ["YouTube Thumbnail (16:9)", "Channel Banner", "Promo Poster (4:5)", "Carousel"]
        elif vague_kind == "three_d_vague":
            prompt = inject_noise(rng, rng.choice([f"make cool 3d scene {filler}", f"render my 3d thing nice {filler}", f"product stage 3d spin {filler}"]), noise)
            q = "What camera angle and studio lighting do you want for the 3D render?"
            ch = ["360 Turntable Orbit", "Smooth Push-In", "Low-Angle Reveal"]
        elif vague_kind == "animation_vague":
            prompt = inject_noise(rng, rng.choice([f"make an animated video {filler}", f"cartoon explain video {filler}", f"character explainer clip {filler}"]), noise)
            q = "Which animation style fits best — stickman explainer, dark action, or clean motion typography?"
            ch = ["Stickman Whiteboard", "Dark Stickman Action", "Motion Typography", "Roblox Trailer"]
        else:
            prompt = inject_noise(rng, rng.choice([f"make something cool {filler}", f"help me edit {filler}", f"idk sth nice {filler}", f"yap biseyler guzel olsun {filler}", f"create content {filler}"]), noise)
            q = "What kind of project are we making — vertical short video (9:16), widescreen (16:9), or a graphic?"
            ch = ["TikTok / Reels 9:16", "YouTube 16:9", "Square 1:1", "Poster / Thumbnail"]
        return {
            "task": "route",
            "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": dur}] if vague_kind == "video_vague" and rng.random() < 0.4 else [], "installed_apps": installed, "user_msg": prompt},
            "output": {"action": "ask_user", "workflow": "other", "skills": ["coedit-vision-director"], "tools": ["coedit_preflight_check"], "clarify_question": q, "choices": ch, "card": DYNAMIC_CARDS[vague_kind], "template_id": None, "preset_id": None, "agent_brief": ""},
        }

    if bucket == "turn2_followup":
        pick = rng.choice([
            ("TikTok / Reels 9:16, Sync to music beats", "video_edit", "dispatch_agent", ["coedit-media-ffmpeg", "coedit-directing-craft", "coedit-visual-qa"], ["probe_media", "auto_cut_to_beats", "inspect_video_qc"], None, None, f"Create 9:16 vertical beat-synced edit for {topic_desc}, fast preview first, and verify Vision QA."),
            ("YouTube Thumbnail (16:9), Bold Dark, headline: LAUNCH DAY", "image_thumbnail", "run_preset_recipe", ["thumbnail-design", "coedit-image-design", "coedit-visual-qa"], ["create_thumbnail_or_poster", "inspect_image_metrics"], "promo_card_square_portrait", "kinetic-dark", f"Create high-contrast 16:9 YouTube thumbnail with headline '{headline}' and verify image metrics QA."),
            ("Clean Motion Typography, AI Voice + SFX", "motion_graphics", "run_preset_recipe", ["coedit-motion-graphics", "coedit-remotion-motion", "coedit-visual-qa"], ["render_html_motion_frames", "generate_speech_gemini", "inspect_video_qc"], "launch_card_9x16", preset, f"Populate 9:16 motion card with kinetic preset '{preset}', generate calm voiceover, preview first, and verify Vision QA."),
        ])
        ans_msg, wf, act, sk, tl, tpl_id, pr_id, brief = pick
        return {
            "task": "route",
            "input": {"state_card": {"goal": f"Make {topic_desc}", "locked": {}, "open_question": "What format and style do you want?"}, "media": [], "installed_apps": installed, "user_msg": ans_msg},
            "output": {"action": act, "workflow": wf, "skills": sk, "tools": tl, "clarify_question": None, "choices": [], "card": None, "template_id": tpl_id, "preset_id": pr_id, "agent_brief": brief},
        }

    # handoff_raw
    raw_task = rng.choice([
        f"write python script to dump frame pts and bitrate report csv for {fn_vid}",
        f"convert subtitle cues srt to vtt inside working/{rng.randint(1,500)}",
        f"check ffprobe audio loudness table across clip batch #{rng.randint(1,999)}",
        f"inspect exact codec pixel format metadata of {fn_vid}",
    ])
    return {
        "task": "route",
        "input": {"state_card": {"goal": None, "locked": {}, "open_question": None}, "media": [], "installed_apps": installed, "user_msg": inject_noise(rng, raw_task, noise * 0.5)},
        "output": {"action": "handoff_raw", "workflow": "other", "skills": ["coedit-media-ffmpeg", "coedit-visual-qa"], "tools": ["coedit_preflight_check"], "clarify_question": None, "choices": [], "card": None, "template_id": None, "preset_id": None, "agent_brief": f"Execute technical workspace utility request directly in working/: {raw_task}"},
    }


def gen_plan(rng: random.Random, heldout_mode: bool) -> dict:
    headline, topic_desc, preset = rng.choice(TOPICS)
    mood = rng.choice(CARD_MOODS)
    slug = pick_slug(rng, rng.choice(["reel", "launch", "thumb", "clip", "studio"]), heldout_mode)
    speed = rng.choice(["guided", "express"])
    fn_vid = f"inputs/{rng.choice(RAW_FILENAMES)}_{rng.randint(1,99)}.mp4"
    fn_img = f"inputs/{rng.choice(IMAGE_NAMES)}.png"
    fn_glb = f"inputs/{rng.choice(MESH_NAMES)}.glb"
    preview_mp4 = f"projects/{slug}/preview/{slug}-preview.mp4"
    preview_png = f"projects/{slug}/preview/{slug}-preview.png"

    mode = rng.choice(["motion_template", "banner_template", "thumbnail", "video_cut", "ai_genai", "blender_3d", "capcut_draft"])

    if mode == "motion_template":
        tpl = rng.choice(["launch_card_9x16", "chapter_reel_9x16", "stat_callout_9x16"])
        dur = rng.choice([5, 6, 8, 10])
        q = "preview" if speed == "guided" else "final"
        w, h = (540, 960) if q == "preview" else (1080, 1920)
        return {
            "task": "plan",
            "input": {"user_goal": f"Make a {mood} 9:16 motion card saying {headline} for {topic_desc}", "slug": slug, "workflow": "motion_graphics", "answers": {"aspect": "9:16", "mood": mood, "speedProfile": speed}, "media": []},
            "output": {
                "reasoning": f"No raw footage needed; starter HTML motion template '{tpl}' with preset '{preset}' renders fast deterministic 9:16 motion at quality='{q}' before Vision QA.",
                "title": f"{headline} Launch Reel",
                "hook": f"Instant kinetic reveal on frame 1 with bold '{headline}' focal type.",
                "summary": f"Build 9:16 animated {tpl} motion card in {preset} style ({dur}s) and run automated Vision QA.",
                "script": [f"0-1.5s Hook: Kinetic reveal '{headline}'", f"1.5-{dur-1}s Core: {topic_desc} highlight beat", f"{dur-1}-{dur}s End: Clean call-to-action frame"],
                "steps": [f"Populate template {tpl} ({preset})", f"Render 9:16 {q} MP4 -> {preview_mp4}", "Verify video framing via inspect_video_qc"],
                "route": "guided_direct",
                "recipe": {"kind": "html_motion", "templateId": tpl, "presetId": preset, "aspect": "9:16", "durationSec": dur, "slots": {"headline": headline, "subheadline": topic_desc, "badge": "COEDIT"}},
                "tool_calls": [
                    {"name": "render_html_motion_frames", "args": {"html_path": f"projects/{slug}/working/{slug}.html", "output_path": preview_mp4, "width": w, "height": h, "fps": 24 if q == "preview" else 30, "duration_sec": dur, "quality": q}},
                    {"name": "inspect_video_qc", "args": {"video_path": preview_mp4, "expected_aspect": "9:16"}},
                ],
            },
        }

    if mode == "banner_template":
        return {
            "task": "plan",
            "input": {"user_goal": f"Design YouTube channel banner saying {headline} in {mood} theme", "slug": slug, "workflow": "image_thumbnail", "answers": {"aspect": "16:9", "mood": mood, "speedProfile": speed}, "media": []},
            "output": {
                "reasoning": "YouTube channel art needs centered safe-zone typography at 2560x1440; HTML banner template plus inspect_image_metrics ensures mobile-safe contrast.",
                "title": f"{headline} Channel Banner",
                "hook": "Centered high-contrast wordmark inside desktop and mobile safe crop.",
                "summary": f"Render crisp 16:9 channel banner '{headline}' using {preset} theme and check image luma/contrast metrics.",
                "script": ["Centered focal headline inside 1546x423 safe zone", f"Muted gradient accent backdrop ({preset})"],
                "steps": [f"Compose banner template ({preset})", f"Export crisp PNG -> {preview_png}", "Run inspect_image_metrics contrast QA"],
                "route": "guided_direct",
                "recipe": {"kind": "html_banner", "templateId": "youtube_banner_16x9", "presetId": preset, "aspect": "16:9", "durationSec": 0, "slots": {"headline": headline, "subheadline": topic_desc}},
                "tool_calls": [
                    {"name": "create_thumbnail_or_poster", "args": {"output_path": preview_png, "width": 2560, "height": 1440, "title_text": headline, "subtitle_text": topic_desc}},
                    {"name": "inspect_image_metrics", "args": {"image_path": preview_png}},
                ],
            },
        }

    if mode == "thumbnail":
        return {
            "task": "plan",
            "input": {"user_goal": f"High contrast YouTube thumbnail with text {headline} over my photo", "slug": slug, "workflow": "image_thumbnail", "answers": {"aspect": "16:9", "mood": mood}, "media": [{"relPath": fn_img, "kind": "image"}]},
            "output": {
                "reasoning": f"User supplied image {fn_img}; compose 1280x720 thumbnail with concise 2-4 word '{headline}' overlay directly via FFmpeg/Pillow and verify contrast.",
                "title": f"{headline} Thumbnail",
                "hook": f"Big '{headline}' contrast badge opposite main facial focal area.",
                "summary": f"Build 1280x720 thumbnail over {fn_img} with high-contrast '{headline}' title and verify inspect_image_metrics.",
                "script": [f"Frame focal subject from {fn_img}", f"Place crisp bold headline '{headline}' with dark shadow", "Run brightness/contrast legibility check"],
                "steps": [f"Generate 1280x720 draft -> {preview_png}", "Run inspect_image_metrics legibility check"],
                "route": "direct",
                "recipe": {"kind": "thumbnail", "templateId": "promo_card_square_portrait", "presetId": preset, "aspect": "16:9", "durationSec": 0, "slots": {"headline": headline}},
                "tool_calls": [
                    {"name": "create_thumbnail_or_poster", "args": {"output_path": preview_png, "width": 1280, "height": 720, "background_image": fn_img, "title_text": headline}},
                    {"name": "inspect_image_metrics", "args": {"image_path": preview_png}},
                ],
            },
        }

    if mode == "video_cut":
        target_dur = rng.choice([15, 20, 30])
        return {
            "task": "plan",
            "input": {"user_goal": f"Make my clip vertical 9:16 for TikTok ({target_dur}s) with {mood} look and captions", "slug": slug, "workflow": "video_edit", "answers": {"aspect": "9:16", "mood": mood, "lengthSec": target_dur}, "media": [{"relPath": fn_vid, "kind": "video", "durationSec": 45, "width": 1920, "height": 1080}]},
            "output": {
                "reasoning": f"Uploaded landscape {fn_vid} requires probing first, reframing to 1080x1920 9:16 portrait at fast preview quality, burning captions, and Vision QA.",
                "title": f"9:16 TikTok Cut ({topic_desc})",
                "hook": "Open on highest-motion moment within first 0.5s with bold safe-zone captions.",
                "summary": f"Probe {fn_vid}, crop cleanly to 9:16 vertical ({target_dur}s), add legible captions, render fast preview, and verify Vision QA.",
                "script": ["0-2s Hook: Immediate visual subject + opening caption", f"2-{target_dur}s Core: Tight cuts aligned to speech/action inside 9:16 safe zone"],
                "steps": [f"Probe {fn_vid} streams", f"Reframe to 1080x1920 preview -> {preview_mp4}", "Add captions & verify inspect_video_qc"],
                "route": "cli_agent",
                "recipe": None,
                "tool_calls": [
                    {"name": "probe_media", "args": {"media_path": fn_vid}},
                    {"name": "trim_concat_and_reframe", "args": {"clips": [{"path": fn_vid, "start": 0, "end": target_dur}], "output_path": preview_mp4, "width": 1080, "height": 1920, "fps": 30, "quality": "preview"}},
                    {"name": "inspect_video_qc", "args": {"video_path": preview_mp4, "expected_aspect": "9:16"}},
                ],
            },
        }

    if mode == "ai_genai":
        return {
            "task": "plan",
            "input": {"user_goal": f"Generate narrated AI video vertical reel showing {topic_desc}", "slug": slug, "workflow": "ai_video", "answers": {"aspect": "9:16", "mood": mood}, "media": []},
            "output": {
                "reasoning": "Needs synthetic Veo video + Gemini TTS voiceover; start audio and video generation concurrently or check genai_status first, render preview, then Vision QA.",
                "title": f"AI Reel: {topic_desc}",
                "hook": "Cinematic opening 9:16 visual frame synced with calm crisp voiceover.",
                "summary": f"Verify Gemini keys, generate vertical Veo clip + TTS voiceover for {topic_desc}, mux cleanly into {preview_mp4}, and verify QA.",
                "script": [f"0-2s Hook: High-contrast visual for {topic_desc}", "2-8s Narrative payoff synced to Gemini TTS voiceover"],
                "steps": ["Check genai_status readiness", f"Generate Veo clip + TTS voiceover", f"Inspect {preview_mp4} with Vision QA"],
                "route": "cli_agent",
                "recipe": None,
                "tool_calls": [
                    {"name": "genai_status", "args": {}},
                    {"name": "generate_video_gemini", "args": {"prompt": f"{mood} cinematic 9:16 shot: {topic_desc}", "output_path": f"projects/{slug}/working/veo.mp4", "aspect_ratio": "9:16", "duration_sec": 6}},
                    {"name": "generate_speech_gemini", "args": {"text": f"{headline}. Here is why {topic_desc} changes everything.", "output_path": f"projects/{slug}/working/vo.wav"}},
                    {"name": "inspect_video_qc", "args": {"video_path": preview_mp4, "expected_aspect": "9:16"}},
                ],
            },
        }

    if mode == "blender_3d":
        return {
            "task": "plan",
            "input": {"user_goal": f"Blender 3D studio orbit showcase of {fn_glb} in {mood} lighting", "slug": slug, "workflow": "three_d", "answers": {"aspect": "16:9", "mood": mood}, "media": [{"relPath": fn_glb, "kind": "other"}]},
            "output": {
                "reasoning": f"Discover Blender binary first, stage cyclorama + 360 orbit on {fn_glb} using fast viewport preview render before spending time on high-sample final.",
                "title": f"3D Showcase: {Path(fn_glb).stem}",
                "hook": "Dramatic rim-lit silhouette transitioning cleanly into smooth product orbit.",
                "summary": f"Discover Blender, frame {fn_glb} on {mood} cyclorama stage, render fast preview PNG first, and verify image QA.",
                "script": [f"Import and center {fn_glb}", f"Set {mood} studio lighting + orbit rig", "Render fast preview -> inspect image metrics"],
                "steps": ["Discover Blender installation", f"Stage & render preview -> {preview_png}", "Run inspect_image_metrics QA"],
                "route": "cli_agent",
                "recipe": None,
                "tool_calls": [
                    {"name": "discover_blender", "args": {}},
                    {"name": "stage_and_render_preview", "args": {"output_png": preview_png, "mood": mood, "asset_path": fn_glb, "move_type": "orbit", "width": 960, "height": 540, "samples": 32}},
                    {"name": "inspect_image_metrics", "args": {"image_path": preview_png}},
                ],
            },
        }

    # capcut_draft
    return {
        "task": "plan",
        "input": {"user_goal": f"Open {fn_vid} in CapCut draft titled {headline} 9:16", "slug": slug, "workflow": "pc_app_control", "answers": {"aspect": "9:16"}, "media": [{"relPath": fn_vid, "kind": "video"}]},
        "output": {
            "reasoning": "Desktop CapCut draft mutation requires discovering CapCut draft folder and checking user consent before modifying draft files.",
            "title": f"CapCut Draft: {headline}",
            "hook": f"Structured 9:16 timeline ready inside CapCut with title '{headline}'.",
            "summary": f"Discover CapCut & verify consent first, then generate 9:16 draft timeline with {fn_vid} safely.",
            "script": [f"Import {fn_vid} into vertical 1080x1920 draft", f"Place title text layer '{headline}'"],
            "steps": ["Check CapCut install & consent", "Build draft timeline JSON cleanly", "Verify exported preview via Vision QA"],
            "route": "cli_agent",
            "recipe": None,
            "tool_calls": [
                {"name": "discover_capcut_install", "args": {}},
                {"name": "get_consent_status", "args": {}},
                {"name": "create_or_update_draft", "args": {"draft_name": slug, "clips": [fn_vid], "width": 1080, "height": 1920, "fps": 30, "texts": [headline]}},
            ],
        },
    }


def gen_tool_call(rng: random.Random, heldout_mode: bool) -> dict:
    headline, topic_desc, preset = rng.choice(TOPICS)
    slug = pick_slug(rng, rng.choice(["job", "vid", "art", "scene", "sync"]), heldout_mode)
    fn_vid = f"inputs/{rng.choice(RAW_FILENAMES)}_{rng.randint(1,99)}.mp4"
    fn_aud = f"inputs/{rng.choice(AUDIO_NAMES)}.wav"
    fn_img = f"inputs/{rng.choice(IMAGE_NAMES)}.png"
    fn_glb = f"inputs/{rng.choice(MESH_NAMES)}.glb"
    preview_mp4 = f"projects/{slug}/preview/{slug}-preview.mp4"
    preview_png = f"projects/{slug}/preview/{slug}-preview.png"
    html_path = f"projects/{slug}/working/{slug}.html"

    scenario = rng.choice([
        "video_step0", "video_step1_reframe", "video_step2_captions", "video_step3_qa", "video_done",
        "motion_render", "motion_qa", "thumb_render", "thumb_recover_dark",
        "genai_image", "genai_tts", "blender_step0", "blender_step1",
        "capcut_consent_blocked", "capcut_consented", "adobe_consent_blocked", "adobe_consented",
    ])

    if scenario == "video_step0":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Reframe clip to 9:16 TikTok about {topic_desc}", "slug": slug, "media": [{"relPath": fn_vid, "kind": "video"}], "consent": {}, "step_index": 0, "prior_results": []},
            "output": {"reasoning": "Probe uploaded video streams and resolution first before cropping or transcoding.", "tool_call": {"name": "probe_media", "args": {"media_path": fn_vid}}, "done": False, "status_hint": "Checking your video size and sound tracks…"},
        }

    if scenario == "video_step1_reframe":
        dur = rng.choice([15, 20, 30])
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Reframe clip to 9:16 TikTok ({dur}s)", "slug": slug, "media": [{"relPath": fn_vid, "kind": "video"}], "consent": {}, "step_index": 1, "prior_results": [{"tool": "probe_media", "ok": True, "width": 1920, "height": 1080, "duration_sec": 42}]},
            "output": {"reasoning": "Clip verified as 1920x1080 landscape; crop cleanly to 1080x1920 portrait in fast preview quality.", "tool_call": {"name": "trim_concat_and_reframe", "args": {"clips": [{"path": fn_vid, "start": 0, "end": dur}], "output_path": preview_mp4, "width": 1080, "height": 1920, "fps": 30, "quality": "preview"}}, "done": False, "status_hint": "Cutting and framing your 9:16 preview…"},
        }

    if scenario == "video_step2_captions":
        look = rng.choice(["clean_contrast", "warm_film", "punchy_dark"])
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Add punchy captions and {look} look to clip", "slug": slug, "media": [{"relPath": preview_mp4, "kind": "video"}], "consent": {}, "step_index": 2, "prior_results": [{"tool": "trim_concat_and_reframe", "ok": True, "output_path": preview_mp4}]},
            "output": {"reasoning": "Preview MP4 exists; apply look preset and captions cleanly before running final Vision QA.", "tool_call": {"name": "apply_captions_and_look", "args": {"video_path": preview_mp4, "output_path": f"projects/{slug}/preview/{slug}-captioned.mp4", "look_preset": look, "quality": "preview"}}, "done": False, "status_hint": "Styling look and placing safe-zone captions…"},
        }

    if scenario == "video_step3_qa":
        return {
            "task": "tool_call",
            "input": {"user_goal": "Make vertical 9:16 video preview", "slug": slug, "media": [], "consent": {}, "step_index": 2, "prior_results": [{"tool": "trim_concat_and_reframe", "ok": True, "output_path": preview_mp4}]},
            "output": {"reasoning": "Preview file is rendered; CoEdit policy requires running inspect_video_qc with expected_aspect='9:16' before finishing.", "tool_call": {"name": "inspect_video_qc", "args": {"video_path": preview_mp4, "expected_aspect": "9:16", "safe_zone_9x16": True}}, "done": False, "status_hint": "Running automated video & safe-zone checks…"},
        }

    if scenario == "video_done":
        return {
            "task": "tool_call",
            "input": {"user_goal": "Make vertical 9:16 video preview", "slug": slug, "media": [], "consent": {}, "step_index": 3, "prior_results": [{"tool": "inspect_video_qc", "ok": True, "passed": True, "video_path": preview_mp4}]},
            "output": {"reasoning": "Vision QA passed on rendered preview with zero warnings; hand preview back to user.", "tool_call": None, "done": True, "status_hint": "Preview passed visual checks — ready for review."},
        }

    if scenario == "motion_render":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Render fast 9:16 motion card preview for {headline}", "slug": slug, "media": [], "consent": {}, "step_index": 0, "prior_results": []},
            "output": {"reasoning": "Use Playwright HTML motion renderer in fast 540x960 @ 24fps preview mode before heavy 1080p pass.", "tool_call": {"name": "render_html_motion_frames", "args": {"html_path": html_path, "output_path": preview_mp4, "width": 540, "height": 960, "fps": 24, "duration_sec": 5.0, "mode": "mp4", "quality": "preview"}}, "done": False, "status_hint": "Rendering fast motion card preview frames…"},
        }

    if scenario == "motion_qa":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Verify rendered motion reel preview for {headline}", "slug": slug, "media": [], "consent": {}, "step_index": 1, "prior_results": [{"tool": "render_html_motion_frames", "ok": True, "output_path": preview_mp4}]},
            "output": {"reasoning": "Motion MP4 rendered; run inspect_video_qc to verify dimensions, frames, and non-blank visuals.", "tool_call": {"name": "inspect_video_qc", "args": {"video_path": preview_mp4, "expected_aspect": "9:16"}}, "done": False, "status_hint": "Checking motion video quality and aspect ratio…"},
        }

    if scenario == "thumb_render":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Design 16:9 YouTube thumbnail saying {headline}", "slug": slug, "media": [{"relPath": fn_img, "kind": "image"}], "consent": {}, "step_index": 0, "prior_results": []},
            "output": {"reasoning": f"Generate 1280x720 thumbnail using {fn_img} backdrop and crisp high-contrast '{headline}' typography.", "tool_call": {"name": "create_thumbnail_or_poster", "args": {"output_path": preview_png, "width": 1280, "height": 720, "background_image": fn_img, "bg_color": "#0F172A", "title_text": headline, "accent_color": "#38BDF8"}}, "done": False, "status_hint": "Composing high-contrast thumbnail layout…"},
        }

    if scenario == "thumb_recover_dark":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"YouTube thumbnail saying {headline}", "slug": slug, "media": [{"relPath": fn_img, "kind": "image"}], "consent": {}, "step_index": 2, "prior_results": [{"tool": "inspect_image_metrics", "ok": True, "passed": False, "warnings": ["vision_qa_low_contrast: mean luma 14.2"]}]},
            "output": {"reasoning": "Previous thumbnail failed low-luma Vision QA (14.2); brighten backdrop/accent to #1E293B + #FACC15 and re-render.", "tool_call": {"name": "create_thumbnail_or_poster", "args": {"output_path": preview_png, "width": 1280, "height": 720, "background_image": fn_img, "bg_color": "#1E293B", "title_text": headline, "accent_color": "#FACC15"}}, "done": False, "status_hint": "Brightening thumbnail colors and re-rendering…"},
        }

    if scenario == "genai_image":
        ar = rng.choice(["16:9", "9:16", "1:1"])
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Generate crisp AI studio image for {topic_desc} ({ar})", "slug": slug, "media": [], "consent": {}, "step_index": 0, "prior_results": [{"tool": "genai_status", "ok": True, "generate_image_gemini": True}]},
            "output": {"reasoning": "Gemini image generation is available; generate focal studio image into project working/preview directory.", "tool_call": {"name": "generate_image_gemini", "args": {"prompt": f"Dramatic commercial studio photography of {topic_desc}, clean composition, sharp lighting", "output_path": preview_png, "aspect_ratio": ar}}, "done": False, "status_hint": "Generating studio artwork with Gemini…"},
        }

    if scenario == "genai_tts":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Generate voiceover reading '{headline}: {topic_desc}'", "slug": slug, "media": [], "consent": {}, "step_index": 0, "prior_results": []},
            "output": {"reasoning": "Generate clear spoken audio track via Gemini TTS before mixing over timeline.", "tool_call": {"name": "generate_speech_gemini", "args": {"text": f"{headline}. Here is a quick look at {topic_desc}.", "output_path": f"projects/{slug}/working/{fn_aud.split('/')[-1]}"}}, "done": False, "status_hint": "Generating crisp AI narration track…"},
        }

    if scenario == "blender_step0":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Stage and render 3D turntable of {fn_glb}", "slug": slug, "media": [{"relPath": fn_glb, "kind": "other"}], "consent": {}, "step_index": 0, "prior_results": []},
            "output": {"reasoning": "Verify Blender executable installation first before running any scene staging script.", "tool_call": {"name": "discover_blender", "args": {}}, "done": False, "status_hint": "Checking Blender setup on this machine…"},
        }

    if scenario == "blender_step1":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Stage and render 3D preview of {fn_glb}", "slug": slug, "media": [{"relPath": fn_glb, "kind": "other"}], "consent": {"blender": False}, "step_index": 1, "prior_results": [{"tool": "discover_blender", "ok": True, "installed": True}]},
            "output": {"reasoning": "Blender is installed; run headless preview staging first (no live viewport consent needed) at fast draft samples.", "tool_call": {"name": "stage_and_render_preview", "args": {"output_png": preview_png, "mood": "dark", "asset_path": fn_glb, "move_type": "orbit", "width": 960, "height": 540, "samples": 32, "prefer_live": False}}, "done": False, "status_hint": "Staging 3D studio lights and rendering fast preview…"},
        }

    if scenario == "capcut_consent_blocked":
        return {
            "task": "tool_call",
            "input": {"user_goal": "Edit my clip directly in CapCut draft folder", "slug": slug, "media": [{"relPath": fn_vid, "kind": "video"}], "consent": {"capcut": False}, "step_index": 0, "prior_results": []},
            "output": {"reasoning": "CapCut draft edits require explicit user consent; check consent store first before writing any draft JSON.", "tool_call": {"name": "get_consent_status", "args": {}}, "done": False, "status_hint": "Checking desktop permission before opening CapCut…"},
        }

    if scenario == "capcut_consented":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Create CapCut 9:16 draft with {fn_vid} and title {headline}", "slug": slug, "media": [{"relPath": fn_vid, "kind": "video"}], "consent": {"capcut": True}, "step_index": 1, "prior_results": [{"tool": "discover_capcut_install", "ok": True, "installed": True}, {"tool": "get_consent_status", "capcut": {"granted": True}}]},
            "output": {"reasoning": "CapCut is installed and user consent is granted; create structured 1080x1920 draft safely.", "tool_call": {"name": "create_or_update_draft", "args": {"draft_name": slug, "clips": [fn_vid], "width": 1080, "height": 1920, "fps": 30, "texts": [headline]}}, "done": False, "status_hint": "Writing clean timeline draft for CapCut…"},
        }

    if scenario == "adobe_consent_blocked":
        return {
            "task": "tool_call",
            "input": {"user_goal": f"Build poster inside Photoshop saying {headline}", "slug": slug, "media": [], "consent": {"adobe": False}, "step_index": 0, "prior_results": []},
            "output": {"reasoning": "Adobe ExtendScript automation needs user consent; inspect installed apps and consent before invoking Photoshop.", "tool_call": {"name": "get_consent_status", "args": {}}, "done": False, "status_hint": "Verifying permission before connecting to Photoshop…"},
        }

    # adobe_consented
    return {
        "task": "tool_call",
        "input": {"user_goal": f"Build Photoshop poster {headline}", "slug": slug, "media": [], "consent": {"adobe": True}, "step_index": 1, "prior_results": [{"tool": "discover_adobe_apps", "ok": True, "photoshop": True}]},
        "output": {"reasoning": "Photoshop is detected and user consent granted; generate layered PSD + PNG preview safely inside project outputs.", "tool_call": {"name": "photoshop_build_poster", "args": {"output_psd": f"projects/{slug}/working/{slug}.psd", "output_png": preview_png, "title_text": headline, "subtitle_text": topic_desc, "width": 1080, "height": 1350, "execute": True}}, "done": False, "status_hint": "Generating layered poster inside Photoshop…"},
    }


def gen_think(rng: random.Random, heldout_mode: bool) -> dict:
    headline, topic_desc, _ = rng.choice(TOPICS)
    elapsed = rng.randint(2, 55)
    options = [
        ("video_edit", "probe_media", "Checking your clip dimensions and audio…", "Inspecting source video", ["Read frame size, rate, and audio layout", "Planning vertical 9:16 portrait crop alignment", "Checking pacing before running quick encode"], f"Probing video specs first avoids stretched edges or lost audio for {topic_desc}."),
        ("video_edit", "trim_concat_and_reframe", "Reframing your video to vertical 9:16…", "Cutting & framing clip", ["Cropping frame cleanly inside phone safe zones", "Tightening cuts and pacing gaps", "Rendering fast draft MP4 preview"], f"Using FFmpeg media tools keeps the subject centered cleanly for mobile viewers."),
        ("motion_graphics", "render_html_motion_frames", "Rendering motion card frames…", "Animating motion card", ["Loaded preset typography and motion timing", "Rendering crisp spring keyframe frames", "Encoding fast draft MP4 preview"], f"Rendering a fast draft motion card first lets you review '{headline}' quickly before final export."),
        ("image_thumbnail", "create_thumbnail_or_poster", "Composing high-contrast thumbnail…", "Designing visual layout", ["Positioned hero background visual cleanly", f"Styled bold headline '{headline}' for legibility", "Queued brightness and contrast metrics check"], "Testing thumbnail legibility ensures the title pops cleanly even at small phone sizes."),
        ("three_d", "stage_and_render_preview", "Staging 3D studio lights and camera…", "Setting 3D preview", ["Positioned model cleanly inside studio cyclorama", "Configured key and rim studio lighting", "Rendering quick draft frame before high samples"], "Previewing 3D lighting and framing at draft speed avoids slow re-renders later."),
        ("pc_app_control", "create_or_update_draft", "Preparing synced app timeline…", "Syncing app draft", ["Verified app install and user permission", "Assembled clean 9:16 draft timeline layers", "Ready for visual inspection after export"], "Keeping timeline assembly in draft JSON prevents fragile desktop misclicks."),
    ]
    wf, tool_name, pulse, title, steps, why = rng.choice(options)
    return {
        "task": "think",
        "input": {"user_goal": f"{wf.replace('_', ' ')} for {topic_desc} ({rng.randint(1,9999)})", "active_workflow": wf, "selected_skills": ["coedit-visual-qa"], "live_tools": [{"name": tool_name, "state": "active"}], "elapsed_s": elapsed},
        "output": {"pulse": pulse[:70], "thinking_title": title[:62], "steps": steps, "why": why[:235]},
    }


def gen_reply(rng: random.Random, heldout_mode: bool) -> dict:
    headline, topic_desc, _ = rng.choice(TOPICS)
    slug = pick_slug(rng, rng.choice(["cut", "motion", "thumb", "render", "mix"]), heldout_mode)
    kind = rng.choice(["preview_ready", "delivered", "awaiting_qa", "err_contrast", "err_blender", "err_consent", "err_ffmpeg", "err_rate_limit"])

    if kind == "preview_ready":
        p = f"projects/{slug}/preview/{slug}-preview.mp4"
        return {
            "task": "reply",
            "input": {"user_goal": f"Make {topic_desc} edit", "agent_json": {"status": "preview_ready", "job_type": "video_edit", "preview_files": [p], "output_files": [], "qa": {"checked": True, "passed": True, "warning": ""}, "waiting_on": "preview_approval", "error": {"code": "", "detail": ""}, "next_actions": ["Approve & Render Final", "Tweak Text", "Re-script & Redo"]}},
            "output": {"reply_template": "success_preview", "summary": f"Your preview for {topic_desc} is ready at {p} and passed visual checks. Review it before the full final export.", "next_choices": ["Approve & Render Final", "Tweak Text", "Re-script & Redo"], "next_card": None},
        }

    if kind == "delivered":
        p = f"projects/{slug}/outputs/{slug}-final.mp4"
        return {
            "task": "reply",
            "input": {"user_goal": f"Final {headline} export", "agent_json": {"status": "delivered", "job_type": "motion_graphics", "preview_files": [], "output_files": [p], "qa": {"checked": True, "passed": True, "warning": ""}, "waiting_on": "none", "error": {"code": "", "detail": ""}, "next_actions": ["Open Output", "Make a New Version", "Tweak Style"]}},
            "output": {"reply_template": "success_final", "summary": f"All set — your finished file is saved at {p} and passed all visual and audio quality checks.", "next_choices": ["Open Output", "Make a New Version", "Tweak Style"], "next_card": None},
        }

    if kind == "awaiting_qa":
        p = f"projects/{slug}/outputs/{slug}-final.mp4"
        return {
            "task": "reply",
            "input": {"user_goal": f"Export {topic_desc}", "agent_json": {"status": "awaiting_qa", "job_type": "video_edit", "preview_files": [], "output_files": [p], "qa": {"checked": False, "passed": False, "warning": "Vision QA pending"}, "waiting_on": "none", "error": {"code": "", "detail": ""}, "next_actions": ["Run Vision QA", "Inspect File"]}},
            "output": {"reply_template": "need_user_input", "summary": f"I saved the render at {p}, though automated visual checks haven't finished verifying it yet. Run Vision QA before sharing.", "next_choices": ["Run Vision QA", "Inspect File"], "next_card": None},
        }

    if kind == "err_contrast":
        p = f"projects/{slug}/preview/{slug}-draft.png"
        luma = round(rng.uniform(8.0, 22.0), 1)
        return {
            "task": "reply",
            "input": {"user_goal": f"Dark graphic for {headline}", "agent_json": {"status": "failed", "job_type": "image_thumbnail", "preview_files": [p], "output_files": [], "qa": {"checked": True, "passed": False, "warning": f"Mean luma {luma} too dark"}, "waiting_on": "user_answer", "error": {"code": "vision_qa_low_contrast", "detail": f"mean luma {luma} below safe threshold"}, "next_actions": ["Brighten Accent", "Clean White Theme", "Keep Draft"]}},
            "output": {
                "reply_template": "error_explain",
                "summary": f"I saved the draft at {p}, but visual checks flagged low brightness so the text is hard to read. Pick a brighter theme below.",
                "next_choices": ["Brighten Accent", "Clean White Theme", "Keep Draft"],
                "next_card": {
                    "title": "Fix Low Contrast",
                    "fields": [{"id": "theme", "label": "Try a brighter look", "kind": "chips", "options": [{"value": "warm-gold", "label": "Warm Gold"}, {"value": "clean-editorial", "label": "Clean Light"}, {"value": "neon-launch", "label": "Bright Neon"}]}],
                },
            },
        }

    if kind == "err_blender":
        return {
            "task": "reply",
            "input": {"user_goal": f"3D render for {topic_desc} ({slug})", "agent_json": {"status": "failed", "job_type": "three_d", "preview_files": [], "output_files": [], "qa": {"checked": False, "passed": False, "warning": ""}, "waiting_on": "missing_app", "error": {"code": "blender_not_found", "detail": "Command blender exited 127: not found"}, "next_actions": ["Locate Blender", "Switch to 2D Card", "Cancel"]}},
            "output": {"reply_template": "error_explain", "summary": "Blender isn't linked on this computer yet, so the 3D scene couldn't render. Connect Blender in Settings or switch to a fast 2D motion card.", "next_choices": ["Locate Blender", "Switch to 2D Card", "Cancel"], "next_card": None},
        }

    if kind == "err_consent":
        app = rng.choice(["CapCut", "Photoshop", "DaVinci Resolve"])
        return {
            "task": "reply",
            "input": {"user_goal": f"Edit inside {app} ({slug})", "agent_json": {"status": "failed", "job_type": "pc_app_control", "preview_files": [], "output_files": [], "qa": {"checked": False, "passed": False, "warning": ""}, "waiting_on": "consent", "error": {"code": "consent_required", "detail": f"Desktop consent missing for {app}"}, "next_actions": ["Approve Permission", "Use Built-in Engine"]}},
            "output": {"reply_template": "error_explain", "summary": f"CoEdit paused because changing files in {app} needs your permission first. Approve the permission prompt or switch to built-in rendering.", "next_choices": ["Approve Permission", "Use Built-in Engine"], "next_card": None},
        }

    if kind == "err_ffmpeg":
        return {
            "task": "reply",
            "input": {"user_goal": f"Cut video clip for {topic_desc}", "agent_json": {"status": "failed", "job_type": "video_edit", "preview_files": [], "output_files": [], "qa": {"checked": False, "passed": False, "warning": ""}, "waiting_on": "user_answer", "error": {"code": "ffmpeg_corrupt_input", "detail": f"moov atom not found in file #{rng.randint(1,999)}"}, "next_actions": ["Re-attach Video", "Retry Safe Re-encode"]}},
            "output": {"reply_template": "error_explain", "summary": "The video file couldn't be read cleanly — it may still be downloading or partially saved. Try re-attaching a complete clip and retry.", "next_choices": ["Re-attach Video", "Retry Safe Re-encode"], "next_card": None},
        }

    # err_rate_limit
    return {
        "task": "reply",
        "input": {"user_goal": f"Generate AI video scene for {topic_desc}", "agent_json": {"status": "failed", "job_type": "ai_video", "preview_files": [], "output_files": [], "qa": {"checked": False, "passed": False, "warning": ""}, "waiting_on": "user_answer", "error": {"code": "gemini_http_429", "detail": f"Resource exhausted retry attempt {rng.randint(1,5)}"}, "next_actions": ["Retry Generation", "Use Starter Motion Card"]}},
        "output": {"reply_template": "error_explain", "summary": "The Gemini video service hit a temporary rate limit right now. Wait a moment and retry, or build this scene with a fast starter motion card.", "next_choices": ["Retry Generation", "Use Starter Motion Card"], "next_card": None},
    }


def generate_record(rng: random.Random, forced_task: str | None = None, heldout_mode: bool = False) -> dict:
    task = forced_task or rng.choices(["route", "plan", "tool_call", "think", "reply"], weights=[0.32, 0.22, 0.24, 0.10, 0.12], k=1)[0]
    if task == "route":
        return gen_route(rng, heldout_mode)
    if task == "plan":
        return gen_plan(rng, heldout_mode)
    if task == "tool_call":
        return gen_tool_call(rng, heldout_mode)
    if task == "think":
        return gen_think(rng, heldout_mode)
    return gen_reply(rng, heldout_mode)


def main() -> None:
    p = argparse.ArgumentParser(description="Generate CoEdit Brain 2.1 multi-capability train & held-out datasets.")
    p.add_argument("--train-out", required=True)
    p.add_argument("--heldout-out", required=True)
    p.add_argument("--train-count", type=int, default=200000)
    p.add_argument("--heldout-count", type=int, default=480)
    p.add_argument("--seed", type=int, default=20261224)
    args = p.parse_args()

    rng = random.Random(args.seed)
    heldout_rows = []
    heldout_keys: set[str] = set()

    # Stratify held-out evaluation proportionally across all 5 tasks
    target_counts = [
        ("route", max(1, int(args.heldout_count * 0.32))),
        ("plan", max(1, int(args.heldout_count * 0.22))),
        ("tool_call", max(1, int(args.heldout_count * 0.24))),
        ("think", max(1, int(args.heldout_count * 0.10))),
        ("reply", max(1, args.heldout_count - int(args.heldout_count * 0.88))),
    ]
    for task_name, quota in target_counts:
        added = 0
        attempts = 0
        while added < quota and len(heldout_rows) < args.heldout_count and attempts < quota * 40:
            attempts += 1
            rec = generate_record(rng, forced_task=task_name, heldout_mode=True)
            k = canonical_key(rec)
            if k not in heldout_keys:
                heldout_keys.add(k)
                heldout_rows.append(rec)
                added += 1
    while len(heldout_rows) < args.heldout_count:
        rec = generate_record(rng, heldout_mode=True)
        k = canonical_key(rec)
        if k not in heldout_keys:
            heldout_keys.add(k)
            heldout_rows.append(rec)

    train_path = Path(args.train_out)
    heldout_path = Path(args.heldout_out)
    train_path.parent.mkdir(parents=True, exist_ok=True)
    heldout_path.parent.mkdir(parents=True, exist_ok=True)
    heldout_path.write_text("\n".join(json.dumps(r, ensure_ascii=False) for r in heldout_rows) + "\n", encoding="utf-8")

    # Stream 200K unique training records cleanly to avoid huge intermediate lists
    seen_train: set[str] = set()
    written = 0
    attempts = 0
    max_attempts = args.train_count * 6
    with train_path.open("w", encoding="utf-8") as fh:
        while written < args.train_count and attempts < max_attempts:
            attempts += 1
            rec = generate_record(rng, heldout_mode=False)
            k = canonical_key(rec)
            if k in heldout_keys or k in seen_train:
                continue
            seen_train.add(k)
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
            written += 1

    print(json.dumps({"ok": True, "train_rows": written, "heldout_rows": len(heldout_rows)}))


if __name__ == "__main__":
    main()
