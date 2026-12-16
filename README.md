# CoEdit

**CoEdit** is an MIT-licensed, clone-and-run autonomous creative studio built for **Antigravity (`agy` CLI)** and compatible with **OpenCode**, **Claude Code**, **Cursor**, and **Codex** across **Windows**, **macOS**, and **Linux**.

Describe what you imagine in plain everyday language. CoEdit interviews you without technical jargon, confirms what apps are ready on your computer, prepares drafts/scenes/edits, checks its own frames visually, pauses once mid-way for your preview approval, and delivers verified results.

## What's Inside

- **Jargon-Free Creative Directing & Live Steering**: `.agents/skills/coedit-vision-director`, `.agents/skills/coedit-directing-craft`, and `.agents/skills/coedit-subagent-directing` turn vague ideas into `9:16` hooks, beat-synced edits, 3D product shots, and thumbnails, while supporting live mid-work steering (`Steer now`), conversational reviews, and safe archive-backed remakes (`archive/vN/`).
- **Bundled Collective Skills**: `59` flat skills under `.agents/skills/` plus `coedit-studio-guide` under `plugins/coedit/skills/` (`60` workspace skills total, zero Windows symlinks) covering promo/launch film motion (`product-launch-motion`, `coedit-motion-graphics`, `coedit-remotion-motion`), 60fps stickman storytelling/action (`coedit-stickman-studio`), Roblox Shorts/machinima/thumbnails (`coedit-roblox-content`), multi-source blending (`coedit-multisource-production`), UI & graphic design (`frontend-design`, `brand-guidelines`, `banner-design`, `design-system`, `slides`, `coedit-ui-graphic-design`), Gemini AI media (`nanobanana-prompting`, `omni-prompting`, `gemini-omni-flash-api`, `gemini-api-cli`, `coedit-genai-media`), and runtime-adaptive browser control (`coedit-browser-control`, `chrome-devtools`, `playwright-cli`), with optional heavy/external packs cataloged in `skills/external-catalog.json` and full attribution in `THIRD_PARTY_NOTICES.md`.
- **Self-Managed Toolchain (`~/.coedit/tools/`) & On-Demand Capabilities**: CoEdit Studio Desktop detects missing runtimes (`node`, `uv`, `ffmpeg`, `ffprobe`, `.venv`, `rea`) and missing CLI agents (offering `opencode` or `gemini` if none is installed), installs SHA-256 verified runtimes into user-space `~/.coedit/tools/` on one-click confirmation without `sudo`, tracks versions in `versions.json` for self-updates, and gates external skills/CLIs/`npx`/plugins behind trusted UI approval cards (`request_capability_install` + `inspect_capability_catalog`).
- **Desktop Studio App & Pure Node Engine**: Electron shell (`apps/coedit-desktop/` + `electron-builder` targets for Windows, macOS, and Linux) + pure Node.js backend daemon (`services/coedit-engine/`) + typed SDK & contract (`packages/coedit-client/`, `docs/UI_ENGINE_CONTRACT.md`, `docs/design/desktop-ui-spec.md`), including local `0600` `.coedit/secrets.env` storage for `GEMINI_API_KEY` in Studio Settings. Launch with `npm run app`.
- **5 Specialist Subagents** (`plugins/coedit/agents/`): `coedit_media_editor`, `coedit_designer`, `coedit_3d_artist`, `coedit_app_controller`, and `coedit_qa_reviewer` execute independent tasks concurrently while the coordinator keeps chat responsive and serializes GUI actions via `.coedit/ui_lock.json`.
- **9 Cross-Platform Local MCP Servers** (`mcp-servers/`):
  - `coedit-bootstrap`: Preflight readiness (`coedit_preflight_check`), adaptive browser capability discovery (`inspect_browser_capabilities`), project lifecycle (`init_creative_project`, `list_creative_projects`, `reset_project_for_revision`, checkpoint evidence verification), required-apps check, user consent ledger, capability install catalog/approval (`inspect_capability_catalog`, `request_capability_install`), official bridge installer, and **MCP Factory** (using REA + `mcp-builder` patterns to inspect unseen apps and scaffold + handshake-test + register Python or Node MCP servers).
  - `coedit-genai`: Google Gemini **NanoBanana Pro** image generation/editing (`generate_image_gemini`), **Veo / Omni Flash** video generation (`generate_video_gemini`), **Gemini TTS** voiceover (`generate_speech_gemini`), and deterministic headless Playwright HTML motion / UI design rendering (`render_html_motion_frames`) backed by `.coedit/secrets.env` (`GEMINI_API_KEY`) with free local HTML/FFmpeg/Pillow fallbacks when unset.
  - `coedit-media`: FFmpeg/FFprobe cutting, `9:16` reframing with arbitrary chained `atempo` speeds, LUFS audio ducking (preserving dialogue even when ducking is off), thumbnail/image design, `.fcpxml`/`.otio` timeline interchange, and offline `faster-whisper` auto-captions.
  - `coedit-vision`: Contact sheets, cut-frame grids, black/freeze/silence/loudness QC (`9:16`, `16:9`, `1:1`, `4:5`), `9:16` safe-zone overlays, and window-scoped desktop screenshot diffing.
  - `coedit-blender`: Headless `bpy` previews/finals plus consented live Blender add-on bridge (`addons/coedit_blender_bridge.py`).
  - `coedit-capcut`: Synchronized CapCut local draft JSON authoring (with `.coedit/backups/capcut/` backups) + UI-locked `coedit-pc-control` GUI sync (`.mp4`/`.mov` export detection) + `coedit-media` fallback.
  - `coedit-adobe`: Official ExtendScript (`.jsx`), `aerender`, parametric SVG export, and UI-locked window sync for **Photoshop, After Effects, Premiere Pro, and Illustrator**.
  - `coedit-resolve`: Official **DaVinci Resolve** Python scripting API bridge.
  - `coedit-pc-control`: Consented desktop UI automation on Windows and macOS with Single GUI Cooperative Lock (`ui_lock.json`) and screenshot verification. Linux supports `wmctrl` window listing/focus only; UI editing actions are unavailable.

## Quick Start (Windows `agy` CLI & macOS / Linux)

1. **Clone the repo**:
   ```bash
   git clone https://github.com/Hun49/coedit-studio.git CoEdit
   cd CoEdit
   ```
2. **Run one-command setup** (requires Node.js 20+; offers to install `uv`, `ffmpeg`, `rea`, and Python dependencies cleanly):
   ```bash
   node scripts/setup.mjs
   ```
3. **Check system health anytime**:
   ```bash
   node scripts/doctor.mjs
   ```
4. **Launch CoEdit Desktop Studio** (or launch `agy` directly in CLI):
   ```bash
   npm run app
   # or CLI-only:
   agy
   ```
   Example prompt for a non-technical user:
   > *"I put 4 clips of my sneaker in `projects/sneaker/inputs/`. Make a dramatic 15-second TikTok ad that feels dark and futuristic with bold captions and beat drops."*

5. **Package Desktop App Binaries**:
   ```bash
   npm --prefix apps/coedit-desktop install
   npm --prefix apps/coedit-desktop run pack        # unpacked dir build
   npm --prefix apps/coedit-desktop run dist:mac    # or dist:win / dist:linux
   ```

## Verification & Contract Audit

Run the local verification suite:

```bash
npm test
npm run audit:contracts -- --check
uv run pytest -v tests/
agy plugin validate ./plugins/coedit --strict --json
COEDIT_ELECTRON_SMOKE=1 npm run app
```

The static contract auditor compares documented CoEdit tool calls and skill references against the bundled MCP servers and skills, while Python and Node suites verify preflight state, consent gates, GUI locks, artifact/QA checkpoint verification, custom Python/Node MCP scaffolding, the HTTP/WS Engine + Client SDK, Electron smoke launch, and media/Vision pipelines.

## Safety, Lock & Checkpoint Guarantees

- **Scoped Consent & Wildcard Clarity**: `PreToolUse` hooks (`safety_guard.mjs`) and MCP servers enforce recorded `.coedit/consent.json` permissions and capability scopes (`ui-and-bridge`, `draft-only`, `ui-only`, `bridge-only`, `mcp-factory`, `toolchain`, `read-only`) before UI control, CapCut draft edits, live Blender execution, ExtendScript, Resolve timeline edits, bridge installs, package/skill installs (`curl | sh` denied), or cross-agent MCP registration. Granting `all-desktop-apps` covers desktop apps that have not been explicitly revoked (`coedit-toolchain` never falls back to `all-desktop-apps`). Both hooks (`safety_guard.mjs`, `qa_stop_hook.mjs`) fail closed on malformed input.
- **Cooperative Fail-Closed GUI Lock**: `.coedit/ui_lock.json` serializes desktop focus/click/type/hotkey sequences across parallel subagents using an `O_EXCL` mutex without failing open on contention, requires matching `workflow_id` (or `force=True`) to release an active lock, and treats corrupted lock files as locked.
- **Authenticated Bridges**: Live Blender bridge RPC authenticates with a user-scoped `0600` token (`~/.coedit/blender_bridge.token`), uses typed studio actions for standard workflows, and gates arbitrary `exec_bpy` behind consent and `COEDIT_BLENDER_ALLOW_RAW_EXEC=1`.
- **Trusted Approvals & Type-Matched QA Checkpoints**: `project_store.py` tracks `approval_sources` (`desktop_ui` vs `agent_reported`) and blocks unconfirmed agent self-approval when an active desktop `ui_session.json` is present. `qa_stop_hook.mjs` and `project_store.py` verify output existence inside the project directory plus current, passing, type-matched QA records (`video_qc`, `image_metrics`, or `audio_qc`—rejecting diagnostic-only contact sheets, waveforms, or storyboards).
- **Adaptive Browser Control & Zero-Tamper Policy**: Browser tasks (Figma, Canva, Penpot, web previews) dynamically prefer the active CLI's native browser integration (`opencode` `browse` MCP/plugin, `agy` `chrome-devtools` MCP/plugin, or `playwright-cli`) and pause for user sign-in/2FA. CoEdit never cracks software, patches signed executables, or bypasses licenses, logins, or OS security controls.
- **Test Scope**: Automated tests exercise synthetic/mocked adapters (including mocked Gemini SDK responses in `coedit_genai`), real FFmpeg/Pillow pipelines, `.coedit/secrets.env` `0600` secret masking, and MCP stdio integration cleanly; live Gemini API generation and proprietary host GUI actions (CapCut, Adobe, Resolve, Blender) require a user key / manual validation on machines where those licensed desktop apps are installed.
