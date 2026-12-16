# CoEdit Desktop — UI Design Spec (v1, locked)

Status: **design locked** · Owner: UI design & implementation · Consumers: builder agent (shell/sketch), UI implementation.

This is the single source of truth for the desktop app's visual language, layout, components, and first-run flow. Anything not in here is not decided yet — add it before building it.

---

## 1. Design stance

- **Monochrome, editorial, quiet.** Charcoal ink in dark mode, broken-white paper in light mode. Colour is *information*, never decoration.
- **Pure white buttons & primary text** on dark surfaces. **Dark charcoal buttons & text** on light surfaces.
- **No neon, no glow, no gradients-as-decoration.** Matches the repo's content rules. Hairline borders and lightness steps carry hierarchy.
- **Colour has exactly one meaning each.** If a colour isn't saying something, it isn't on screen.

### Reference DNA (Codex desktop app · OpenCode)

The shell should *feel* like a quiet, typography-led agent workspace in the Codex / OpenCode family — not an AI product page, not a dashboard, not devtools.

**Take from Codex:**
- Calm monochrome chrome, hairline borders, white/charcoal buttons — colour only for status.
- Left sidebar of threads → ours is projects with phase dots; `+ New` button at top, grouped sections, quiet hover states.
- Centered conversation column with a generous empty home state; composer pinned at the bottom, growing upward; COEDIT wordmark embedded at the centre of the empty canvas (never a footer).
- Compact inline tool/step rows that stay out of the reader's way until expanded.

**Take from OpenCode:**
- Dense, confident mono metadata (tool names, durations, paths, slugs) and visible step/activity history in the thread.
- Keyboard-first feel: `⌘K` search, `⌘N`, `⌘\`, `Esc` to dismiss; command/quick-switch muscle memory.
- The right-hand context panel as a live status board (sessions/servers/tools → our Studio panel).
- Tight vertical rhythm, 13px UI base, tabular numbers, no wasted space.

**Deliberately not copied:**
- No model picker, branch/worktree selectors, diff viewers, or raw JSON in the thread — our user is non-technical. Capability detail lives in the Studio panel; tool payloads only behind an explicit expand.
- No terminal aesthetics in the main surface (mono is metadata, never body copy).
- No neon, glassmorphism, gradient glows, or animated backgrounds.

### Semantic colour contract (non-negotiable)

| Colour | Meaning | Examples |
|---|---|---|
| **Blue** | The action | Send button, links, focus ring, selected state, active progress |
| **Green** | Good / ready / passed | App ready, QA passed, gate approved, delivered, "all good" statement that must be seen |
| **Yellow** | Warning / attention needed, not broken | Optional app missing, QA warning, consent not yet granted, deprecated/slow state |
| **Red** | Danger / failed / blocked | Error, QA failed, destructive action, core dependency missing (e.g. FFmpeg) |
| **Cyan** | **Important — read this** (chat responses only) | Assistants' must-see callouts: brief summary, "needs your approval", key decision, mid-way preview request |
| *(neutral)* | Everything else | Buttons, text, structure, chrome |

Rules:
- Cyan is **only** used for "important / pay attention" callouts inside chat responses. Never in chrome, never for buttons, never in the right panel.
- Blue is never used for callouts/status. A blue element is always clickable or in-progress.
- Green appears only when something is genuinely good — a success that must be seen, a passed gate, a ready state. Do not tint decorative items green.
- Yellow and red are never used as accent/"brand" colours.
- Status is never communicated by colour alone: always pair with an icon and/or label.

---

## 2. Tokens

### 2.0 Theme selection

- **Default = follow the OS.** `prefers-color-scheme: dark` → dark tokens; light → light tokens. No app-level default override; a fresh install mirrors the system and updates live if the OS switches.
- **User override:** a three-state control `System · Light · Dark` in the Studio panel settings (right panel → settings icon, `⌘,`), persisting the choice locally. `System` is the default selection. Overriding does not flicker through the system theme, and `⌘,` settings shows the current effective theme.
- Implemented as `data-theme="dark|light"` on the root (resolved from override or `matchMedia`), with all colours read from CSS custom properties — no hard-coded hex in components.
- Native surfaces (title bar, scrollbars, native menus, file pickers) follow `color-scheme: dark light` and the active `data-theme`.

### 2.1 Dark theme

| Token | Hex | Use |
|---|---|---|
| `bg/base` | `#101011` | App canvas, center pane |
| `bg/raised` | `#18181A` | Sidebar, right panel |
| `bg/elevated` | `#212124` | Cards, inputs, popovers |
| `bg/hover` | `#26262A` | Hover state |
| `bg/active` | `#2E2E33` | Pressed / selected-neutral |
| `border/subtle` | `#26262A` | Hairlines, dividers |
| `border/strong` | `#3A3A40` | Input borders, focused containers |
| `text/primary` | `#FFFFFF` | Primary text, button labels on dark |
| `text/secondary` | `#A6A6AE` | Secondary text |
| `text/tertiary` | `#7C7C86` | Meta, placeholders (AA on base) |
| `text/on-light` | `#141415` | Label on white buttons |
| `btn/primary-bg` | `#FFFFFF` | Primary button |
| `btn/primary-hover` | `#EDEDEF` | Primary hover |
| `btn/primary-fg` | `#141415` | Primary label |
| `btn/secondary-bg` | `#1F1F22` | Secondary button |
| `btn/ghost-hover` | `#212124` | Ghost hover |

### 2.2 Light theme

| Token | Hex | Use |
|---|---|---|
| `bg/base` | `#FDFCFA` | Broken-white canvas |
| `bg/raised` | `#F7F4EF` | Cream sidebar / panel |
| `bg/elevated` | `#FFFFFF` | Pure-white cards, inputs |
| `bg/hover` | `#F1EDE6` | Hover state |
| `bg/active` | `#E8E2D8` | Pressed / selected-neutral |
| `border/subtle` | `#E6E0D6` | Hairlines |
| `border/strong` | `#D2CABD` | Input borders |
| `text/primary` | `#1D1C1A` | Primary text (dark charcoal) |
| `text/secondary` | `#5C5A55` | Secondary text |
| `text/tertiary` | `#76736C` | Meta, placeholders (AA on base) |
| `text/on-dark` | `#FFFFFF` | Label on charcoal buttons |
| `btn/primary-bg` | `#1D1C1A` | Primary button |
| `btn/primary-hover` | `#2B2A27` | Primary hover |
| `btn/primary-fg` | `#FFFFFF` | Primary label |
| `btn/secondary-bg` | `#FFFFFF` | Secondary button |
| `btn/ghost-hover` | `#F1EDE6` | Ghost hover |

Light theme must read as *pure white + broken white + soft cream*, elegant and close to white. No grey slabs.

### 2.3 Semantic accents

Each accent = `fg` (text/icon), `solid` (filled control), `tint` (soft background), `line` (tint border). Contrast verified AA against both bases.

| Role | Token | Dark | Light |
|---|---|---|---|
| Blue (action) | `blue/fg` | `#6BA6FF` | `#1D4ED8` |
| | `blue/solid` | `#3B82F6` | `#2563EB` |
| | `blue/solid-hover` | `#2F74E8` | `#1D4ED8` |
| | `blue/tint` | `rgba(59,130,246,.14)` | `rgba(37,99,235,.08)` |
| | `blue/line` | `rgba(107,166,255,.35)` | `rgba(37,99,235,.28)` |
| Green (good) | `green/fg` | `#4ADE80` | `#15803D` |
| | `green/solid` | `#16A34A` | `#16A34A` |
| | `green/tint` | `rgba(74,222,128,.12)` | `rgba(22,163,74,.08)` |
| | `green/line` | `rgba(74,222,128,.32)` | `rgba(22,163,74,.26)` |
| Yellow (warning) | `yellow/fg` | `#FBBF24` | `#B45309` |
| | `yellow/solid` | `#F59E0B` | `#D97706` |
| | `yellow/tint` | `rgba(251,191,36,.12)` | `rgba(217,119,6,.08)` |
| | `yellow/line` | `rgba(251,191,36,.32)` | `rgba(217,119,6,.26)` |
| Red (danger) | `red/fg` | `#F87171` | `#B91C1C` |
| | `red/solid` | `#DC2626` | `#DC2626` |
| | `red/tint` | `rgba(248,113,113,.12)` | `rgba(220,38,38,.07)` |
| | `red/line` | `rgba(248,113,113,.34)` | `rgba(220,38,38,.25)` |
| Cyan (important) | `cyan/fg` | `#22D3EE` | `#0E7490` |
| | `cyan/solid` | `#0891B2` | `#0891B2` |
| | `cyan/tint` | `rgba(34,211,238,.10)` | `rgba(8,145,178,.07)` |
| | `cyan/line` | `rgba(34,211,238,.32)` | `rgba(8,145,178,.24)` |

Send button: dark `blue/solid #3B82F6` + white icon (icon contrast 3.68:1 — meets non-text 3:1); light `#2563EB` + white icon (5.17:1).
Solid-accent buttons always use white label; for small text on solid blue use the darker `#2563EB` step in both themes.

### 2.4 Typography

Bundled offline, all OFL via `next/font/local` or `@fontsource` (no network at runtime).

| Role | Family | Size / line | Weight | Tracking |
|---|---|---|---|---|
| Display (onboarding) | Inter Tight | 32 / 40 | 600 | −0.02em |
| Screen title | Inter Tight | 20 / 28 | 600 | −0.01em |
| Section title | Inter Tight | 15 / 22 | 600 | 0 |
| UI / controls | Inter Tight | 13 / 20 | 450–500 | 0 |
| Chat body | Inter Tight | 14 / 22 | 400 | 0 |
| Meta | Inter Tight | 12 / 16 | 500 | 0 |
| Eyebrow / label | Inter Tight | 11 / 14 | 600 | +0.08em, uppercase |
| Mono (paths, slugs, tools, durations) | JetBrains Mono | 12 / 18 | 400 | 0 |
| Mono chip | JetBrains Mono | 11 / 14 | 500 | 0 |
| Wordmark | Archivo Black | fluid, see §4 | 900 | +0.18em, uppercase |

Numbers in meta (`0.4s`, `12.3 MB`, `-14.0 LUFS`) always use tabular figures.

### 2.5 Spacing, shape, elevation

- Spacing scale: `2, 4, 6, 8, 12, 16, 20, 24, 32, 40, 48, 64` (4px grid).
- Radii: `sm 6` (buttons, inputs, chips) · `md 10` (cards, message blocks) · `lg 14` (composer, modals) · `pill 999`.
- Borders: 1px `border/subtle`; interactive containers move to `border/strong` on focus/hover.
- Elevation: **no coloured shadows, no glow.** Popovers/menus: 1px border + `0 8px 24px rgba(0,0,0,.35)` (dark) / `rgba(29,28,26,.10)` (light). Everything else is flat with lightness steps.
- Control heights: button `sm 28` / `md 34` / `lg 40`; input `36`; sidebar row `34`; top bar `44`.
- Icons: Lucide (ISC), 16px default, 1.5px stroke, 20px in headers. Icon-only buttons need `aria-label`.

### 2.6 Motion

- Durations: `fast 120ms` (hover/press) · `base 180ms` (fades, chips) · `slow 240ms` (panels, sheets) · `tour 320ms` (spotlight move).
- Easing: `cubic-bezier(0.2, 0, 0, 1)` for everything.
- Allowed: fade, 4–8px translate, height/opacity transitions, SVG stroke-draw for check marks, one-pass scan sweep.
- Forbidden: infinite pulse loops, glow pulsing, bounce, confetti, anything over 400ms except spotlight travel.
- `prefers-reduced-motion: reduce` → all transitions become ≤1ms opacity switches; scan sweep and stroke-draw become instant state flips.

### 2.7 Glass layer — "frosted chrome", not liquid glass everywhere

A restrained frosted-glass material is allowed **only for transient layers that float above content**. It is a depth cue, not a decoration. No Apple-style refraction, no specular sweeps, no rainbow edges, no animated blobs, no glass cards in flow.

**Whitelist (only these may be glass):**
- Popovers, menus, tooltips, settings popover
- Command palette (`⌘K`) panel
- Tour tooltip card and the drag-over "Drop to attach" label pill
- Toasts

**Never glass:** sidebar, right Studio panel, top bar, composer, message blocks, gate/consent/delivery cards, inputs, attachment tiles, onboarding steps. Those stay solid `bg/raised` or `bg/elevated`. **Glass floats over content; it never *is* content.** (So: yes to glass popovers, no to glass cards.)

**Tokens**

| Token | Dark | Light |
|---|---|---|
| `glass/bg` | `rgba(28,28,31,.74)` | `rgba(253,252,250,.80)` |
| `glass/blur` | `blur(24px) saturate(1.4)` | `blur(24px) saturate(1.6)` |
| `glass/border` | `rgba(255,255,255,.08)` | `rgba(29,28,26,.08)` |
| `glass/highlight` | `inset 0 1px 0 rgba(255,255,255,.10)` | `inset 0 1px 0 rgba(255,255,255,.70)` |
| `glass/shadow` | `0 16px 40px rgba(0,0,0,.45)` | `0 16px 40px rgba(29,28,26,.14)` |

- Labels inside glass are short (≤ 6 words) and always `text/primary` / `text/secondary`; no long body copy.
- Border radius follows the host component (`md` for popovers, `pill` for the drop label).
- Enter motion: opacity + `scale(.98 → 1)` + 4px rise, 180ms ease-out. No looping shimmer.

**Rules & fallbacks**
- Max **3** blurred layers on screen at once; never nest glass inside glass; never blur over a scrolling video/thumbnail surface that stays live underneath.
- `@supports not (backdrop-filter: blur(1px))` → solid `bg/elevated` fallback.
- `@media (prefers-reduced-transparency: reduce)` → solid `bg/elevated` fallback (no blur, no translucency).
- Settings → Appearance: `Translucent layers` toggle, default **on** for glass-whitelisted surfaces, auto-off under reduced transparency, persisted locally.
- Contrast: worst-case text on glass must still meet 4.5:1 (tint opacity chosen so that white-on-dark-glass over a white backdrop stays ≥ 7:1, and charcoal-on-light-glass over a dark backdrop stays ≥ 7:1).

---

## 3. Shell layout

Window: min **1024 × 700**, default **1360 × 860**. A dedicated **38px window-frame strip** spans the full width *above* all three panes and carries the drag region, the centered `COEDIT STUDIO` label, and — on Windows/Linux — the window controls at the far right. macOS inset traffic lights live in this strip (12px from the top), so **no OS chrome ever overlaps the sidebar**, including when the sidebar is collapsed. The app shell starts below the strip. Sidebar brand (`CoEdit`) sits at the top of the sidebar itself, not in the frame.

```
┌───────────────┬─────────────────────────────────────────┬──────────────────┐
│ ◆ CoEdit      │  sneaker-ad · production                │  SESSION         │
│ + New project │                                         │  phase stepper   │
│ ⌕ Search      │              conversation               │  gates           │
│               │                                         │  ─────────────   │
│ ACTIVE        │   (drop curtain covers this pane,       │  TOOLING         │
│ ● sneaker-ad  │    whole window is a drop target)       │  8 servers       │
│ ● launch-reel │                                         │  26 skills       │
│ DELIVERED     │                                         │  ─────────────   │
│ ○ poster-ss26 │  ┌───────────────────────────────────┐  │  THIS MACHINE    │
│               │  │ +  Describe what you want…   [↑]  │  │  apps + consent  │
│               │  └───────────────────────────────────┘  │  ─────────────   │
│ 7/9 ready  ›  │            C O E D I T                  │  QA LOG          │
│ ⚙ Setup tour  │                                         │                  │
└───────────────┴─────────────────────────────────────────┴──────────────────┘
```

| Region | Width | Collapse |
|---|---|---|
| Left sidebar | `264px` | → `56px` rail (logo + new + phase dots) via ⌘B or toggle |
| Center | flex, min `420px` | — |
| Right panel | `320px` default, drag `300–380px` | Auto-collapse below `1280px` window width to 44px status rail; toggle ⌘\ |

Sidebar and right panel backgrounds are `bg/raised`; center is `bg/base`; separated by 1px `border/subtle`.

### 3.1 Left sidebar

Top → bottom:
1. **Brand row** (44px): small monochrome CoEdit glyph + "CoEdit" 13px/600. Drag region.
2. **New project** — primary button style, full width, label `New project`, shortcut hint `⌘N` on the right in `text/tertiary`. (White-on-charcoal dark; charcoal-on-white light.)
3. **Search** — borderless row with `⌕ Search projects…` + `⌘K`. Filters instantly, no animation.
4. **Project list** — groups `ACTIVE` and `DELIVERED` (eyebrow style). Each row 34px: phase dot (6px) + project name (13px, ellipsis, 1 line) + phase micro-label right (`text/tertiary`, hidden if space < 220px). Hover = `bg/hover`; selected = `bg/active` + 2px left indicator in blue.
   - Phase dot colours: `brief_pending` / `intake` = yellow · `production` / `final_render` / `qa_pending` = blue · `preview_pending` = cyan · `delivered` = green · error = red.
   - Groups with 0 items are hidden. Empty overall state: a quiet 3-line hint + "New project" ghost button.
5. **Bottom dock** (pinned):
   - **Readiness pill** — rows: status dot + `7 of 9 ready` + chevron. Dot: green (all core ready) / yellow (optional missing) / red (core missing, e.g. FFmpeg). Click → focuses right panel "This machine" section.
   - **Setup tour** — ghost row with `⚙`-style icon, label `Setup tour`. Re-runs onboarding.

No account, no avatar, no settings gear (settings live at the bottom of the right panel as an icon).

### 3.2 Center pane

1. **Top bar (44px)** — left: project title (15px/600) + phase chip (pill, uppercase eyebrow, `*_tint` bg + `*_fg` text). Right: toggle buttons for sidebar / right panel. Drag region on empty space. On the home (no project) state: just `CoEdit` label? No — the top bar is empty and only shows drag region + panel toggles.
2. **Conversation / stage** — flex 1, scrolls, max content width `760px` centered, padding `24px 32px`.
3. **Composer** — pinned to the bottom of the center, max width `760px` centered, sits directly above the bottom edge (no footer wordmark).

#### Home state (no project open)
- Stage is the drop canvas: centered quiet copy in `text/secondary` 14px — *"Drop clips, images, audio anywhere — or just tell me what you're making."* with a smaller `text/tertiary` line: *"Video, images, audio, briefs · you can also paste with ⌘V"*.
- Four suggestion chips below (one row, wraps): `Reel`, `Poster`, `3D product shot`, `Thumbnail` — ghost buttons; clicking fills the composer with a starter sentence and focuses it.
- The COEDIT wordmark (see §4) sits centred here, immediately above this copy; it is not rendered anywhere else.

#### Conversation state
- Messages, top → bottom, max width 760px:
  - **User message**: plain text, no bubble fill — 14px/22, white/charcoal, left aligned with a 2px left neutral rule? No: keep it as a quiet block with `You` eyebrow in `text/tertiary` above it. Right-side bubbles read as generic chat app; avoid.
  - **Assistant message**: markdown body 14/22. Inline blocks (below).
  - **Tool call card** (inline, collapsed by default): 32px row with status icon (green check passed · blue spinner running · red x failed), mono tool name, mono duration, chevron. Expanded: params + result summary in JetBrains Mono 12/18 on `bg/elevated`, max height 240px scroll. Running state shows elapsed seconds. Never blocks the thread.
  - **Callout blocks** — 4 kinds, same anatomy (1px border in `*/line`, `*/tint` background, 3px left bar in `*/solid`, icon in `*/fg`, 14px label):
    - `IMPORTANT` (cyan) — the "pay attention" block for brief summary, decisions, preview request.
    - `WARNING` (yellow) — soft caveats, missing optional app, hot audio peak.
    - `DANGER` (red) — failed step, blocked capability.
    - `DONE` / `GOOD` (green) — a success that must be noticed (QA passed, gate approved, delivered).
  - **Gate card** — the approval moments (brief approval, mid-way preview). Elevated card `bg/elevated`, 1px `border/strong`, `md` radius, 16px padding. Header eyebrow `YOUR CALL` in cyan. Body: the plain-English brief fields or the preview contact sheet (2-col image grid, captions) + notes. Footer: primary monochrome button `Yes, start!` / `Looks good — render final` + ghost `Change something…` (focuses composer). Once approved: card locks, header eyebrow flips to green `APPROVED`, buttons removed, timestamp in mono.
  - **Consent card** — when a tool returns `consent_required`: yellow callout body explaining in one plain sentence what CoEdit wants to touch, with primary `Allow for this session` + ghost `Not now`. Wired to `record_user_consent`. After granting: turns green `ALLOWED`.
  - **Delivery card** — final outputs: green eyebrow `DELIVERED`, file rows (thumbnail, name, duration/size in mono, `Open` button, `Show in folder`), QA badge line (`QA passed · −14.0 LUFS · 1080×1920` in mono).
- Streaming: text streams in place; tool call cards appear the moment the call starts.
- Scroll behaviour: auto-follow while at bottom; if user scrolls up, show a floating `Jump to latest ↓` pill bottom-center of stage.

#### Composer
- Container: `bg/elevated`, 1px `border/strong`, radius `lg 14px`, padding `10px 10px 10px 14px`, min-height 52px, grows to 8 lines then scrolls.
- Row 1: textarea (14/22, placeholder `Describe what you want…` in `text/tertiary`, Enter sends, Shift+Enter newline, auto-grow).
- Row 2 (only when attachments exist): attachment tiles, 64×44 thumbnails radius `sm`, filename 12px truncated, mono duration/size, hover `×` remove. Tiles wrap; max 8 visible + `+N more`.
- Controls: left `+` attach button (ghost icon), right **Send** round 32px blue button with white up-arrow; disabled = `bg/active` with `text/tertiary` arrow.
- **Busy state**: send swaps to a neutral stop button (square icon, secondary style); a 2px blue determinate bar runs along the composer's bottom edge when progress is known, indeterminate thin sweep otherwise; a mono line above the composer shows the step (`rendering final cut · 40% · 0:38`). Cancel = confirm popover only for renders > 10s.
- Focus: border becomes `blue/line` + 2px blue focus ring at 2px offset on the whole container? No — use `box-shadow: 0 0 0 2px blue/tint` + border `blue/fg/50%` (no glow; it's a ring).
- Error state (send failed / offline): composer border `red/line`, inline red line above controls with one-line reason + retry.

#### Drag & drop (whole window)
- **Idle**: no drop chrome. Home state shows the quiet copy hint only.
- **Only the chat canvas is a drop target.** Dragging over the sidebar or the Studio panel shows no curtain and sets `dropEffect: none`; a drop there is ignored with a one-line warning. There is no dimming of the rest of the app.
- **Over the canvas**: 2px inner border `blue/solid` inset 8px, `blue/tint` wash, floating pill: `Drop to attach · 3 files`, hint `Files stay in the composer until you send`.
- **On drop**: files become composer attachments — **no project is created and nothing is uploaded yet**. Attachment tiles pop in (180ms) with real thumbnails (image object URL, video first-frame JPEG), a kind badge, size, and per-file remove. A dashed `+` tile adds more.
- **At send only**: CoEdit creates the project if none is open, imports/uploads the files into `inputs/`, then starts the agent turn.
- **Rejected types** appear as a removable red tile with the reason (`Unsupported: .psd — …`).
- Paste (`⌘V`/`Ctrl+V` files) and the `+` button (native picker) behave identically; DnD is never the only path.

### 3.2.1 Thinking visibility

A **`Thinking`** control sits in the center topbar (`⌘O` on macOS, `Ctrl+O` elsewhere) and mirrors the same action in the command palette. Default: **collapsed**.

- **Collapsed**: assistant messages show a dashed one-line action summary (`2 actions · sync_with_capcut_ui · probe_media`) instead of raw tool cards. While running, a compact activity card shows the current step, step count, elapsed seconds, and the latest one-line reasoning snippet, with a `Show thinking ⌘O` link. This is the "what's it doing" layer for people who don't want internals.
- **Expanded**: full tool cards with parameters/results/errors, durations, plus the complete streamed reasoning/response.
- The preference persists locally and applies across projects. Tool payloads are never shown by default.

### 3.3 Right panel — "Studio"

Header row: `STUDIO` eyebrow + icon buttons (toggle, settings). Collapsible sections, each with eyebrow header + count pill + chevron. Persist open/closed per user.

Settings row (opened by the settings icon or `⌘,`): **Appearance** — 3-segment control `System · Light · Dark` (default `System`, see §2.0); plus `Run setup tour` link.

1. **SESSION** (only when a project is open; hidden on home)
   - Phase chip + horizontal 5-step stepper: `Brief · Production · Preview · Render · Delivery`.
     - Done = green dot + `text/primary`; current = blue dot + ring + `text/primary`; upcoming = `text/tertiary` dot.
     - Gates: `Brief` and `Preview` show an extra small `YOUR CALL` cyan marker while pending; clicking it scrolls chat to the gate card.
   - Mapping from `project.json.phase`: `intake`→Brief · `brief_pending`→Brief (gate pending) · `production`→Production · `preview_pending`→Preview (gate pending) · `final_render`→Render · `qa_pending`→Render/QA · `delivered`→Delivery.
   - Last checkpoint note + time in mono, `text/tertiary`.
2. **TOOLING**
   - `MCP SERVERS · 8` — row: 6px status dot (green ready, yellow starting, red error, grey off), server name 13px (strip `coedit-` prefix, capitalise), tool count mono right. Expand → tool names in mono 11px, 2-col wrap.
   - `SKILLS · 26` — row + search field appears when expanded; skill names 13px, grouped `CoEdit` / `Community`. Read-only list.
3. **THIS MACHINE**
   - App rows: status dot + name + state label right. Ready = green `READY`; missing optional = yellow `NOT INSTALLED` + ghost `How to add` which expands install hint + copy button (mono command); missing core (FFmpeg) = red `REQUIRED` + primary-ish `Copy install command`.
   - Consent rows (only for controllable apps): app name + plain-language line (`Let CoEdit prepare CapCut drafts and open them for you.`) + switch. Switch ON = blue track/knob white? Keep monochrome+blue: track `blue/solid` when on, `bg/active` when off. Changing calls `record_user_consent`. Revoking is always available here.
   - Collapsed summary in header when closed: `7/9 ready · 2 consented`.
4. **QA LOG**
   - Last 5 verifications from `qa_state.json`: kind label eyebrow, mono target filename, small thumbnail (contact sheet/posters only), result badge green `PASS` / yellow `WARN` / red `FAIL`. Empty: `Nothing checked yet.`

Panel empty/degraded states: each section shows a single `text/tertiary` line instead of disappearing while loading; on data unavailable show `Unavailable — check the controller.` in yellow.

---

## 4. COEDIT wordmark

- Typeface: **Archivo Black**, uppercase, tracking `+0.18em`, optically centred, `user-select: none`, `aria-hidden`.
- **Home / empty state only.** The wordmark sits **dead centre of the chat canvas**, directly above the hero copy ("Drop clips, images…"), as a debossed element: `text/primary` at **7.5% opacity** on dark, `#1D1C1A` at **6.5%** on light, with a 1px light/dark text-shadow pair so it reads as embedded into the wall. Size `clamp(56px, 9.8vw, 132px)`.
- **Conversation state: no wordmark.** It disappears with the home state; the composer is the bottom of the canvas.
- One optional flourish: fade + rise 8px once when returning to the home state (320ms), then static.

---

## 5. Onboarding — first-run flow

Shape: **full-window setup flow → hands off into the live shell with a 4-stop spotlight tour.** Re-runnable from sidebar `Setup tour`. Skippable at every step except nothing is mandatory to view (everything is revisitable).

Container: centered column max `560px`, `bg/base`, wordmark small top-left in the window drag bar. Step progress = 4 thin segments (not dots), 2px tall, done = blue, current = white/charcoal, upcoming = `border/strong`.

### Step 1 — Hello
- Large wordmark draw-in: letters rise 6px + fade, staggered 24ms (max 320ms total). Once.
- Line: `Your studio is already on this machine.` (Display 32/40). Sub: `CoEdit drives the creative apps you already own — offline, with your permission.` `text/secondary`.
- Primary button: `Begin setup →`. Secondary ghost: `Skip for now`.

### Step 2 — Scan
- Title: `Checking what's ready.` Sub: `Reading your runtimes and creative apps.`
- Real data from `coedit_preflight_check`. Rows (36px): icon, label (`FFmpeg`, `CapCut`, `Blender`, …), state on right.
- Motion: one 400ms scan sweep (a 1px `blue/line` gradient line, one pass only, top→bottom) while rows resolve in real order; each row's state icon draws in (check stroke-draw 240ms, or a neutral `—`). No fake delays — if data returns instantly, the sweep still plays once at reduced travel and rows settle together.
- Row states: ready = green check + `READY` (green); missing optional = yellow `—` + `OPTIONAL` (yellow); missing core = red `!` + `REQUIRED` (red); checking = neutral spinner.
- Bottom: primary `Continue` enabled once scan completes (even with missing items).

### Step 3 — Fix what's missing
- Only shown if something is missing; otherwise skipped silently.
- Title: `A couple of things you could add.` Sub: `Optional — everything below works without them.` (unless core missing: `One thing is required before video work.` in red tint callout.)
- Each missing item = card row: name, one-line why (`Blender — for 3D product shots`), and a ghost `Copy command` button that copies the install hint and flips to green `Copied` for 2s. Consented copy only; never auto-installs.
- Core-missing (FFmpeg): its card is red-tinted at top, button primary `Copy install command`, and the bottom primary reads `Continue anyway` (ghost) — the user is told clearly video steps won't run until it's installed.
- Bottom primaries: `Continue` + ghost `I'll do this later`.

### Step 4 — Trust
- Title: `Nothing happens without your say-so.` Sub: `CoEdit can drive apps on this computer. You choose which, and you can change this any time in the Studio panel.`
- List of controllable/installed apps, each a card row: plain-language permission line + switch (off by default).
  - `FFmpeg · Built-in` — no consent needed, green `READY`.
  - `CapCut` — `Prepare drafts and open them in CapCut for you.`
  - `Desktop control` — `Click and type in other apps when a task needs it.`
  - `MCP factory` — `Add connectors for apps not listed here.`
  - Missing apps listed but disabled (`Install it first`).
- Toggling ON writes `record_user_consent` immediately. Footer microcopy: `Revocable in Studio → This machine.` (links there later).
- Primary: `Continue`; ghost `Decide later`.

### Step 5 — Tour (shell visible behind scrim)
- Shell mounts in home state behind a scrim `rgba(0,0,0,.62)` dark / `rgba(29,28,26,.35)` light with a **spotlight cutout**: target element's rect (8px radius, 8px padding) is cut out of the scrim with a 1.5px `blue/line` ring, no pulsing. Tooltip card (`bg/elevated`, 1px border, `md` radius, 300px wide) sits adjacent; moves 320ms ease between stops.
- Stops (4):
  1. **Sidebar** — `Your projects live here. Every chat becomes a project you can come back to.`
  2. **Composer** — `Describe it like you'd tell a friend. No settings, no jargon.`
  3. **Drop area** (center stage) — `Drop footage, images, or audio anywhere in the window.`
  4. **Right panel** — `The Studio: what's connected, what's ready, and what you've allowed.`
- Tooltip: step counter mono `1 / 4`, title 15/600, body 13/20 secondary, buttons: primary `Next` → final stop `Start creating`; ghost `Skip tour` always. `Esc` skips. Arrow keys / Enter advance.
- Finish: scrim fades, composer autofocuses, hero wordmark already visible. Tour completion stored locally so it never reappears; `Setup tour` in sidebar re-runs it.

---

## 6. Component inventory (for implementation)

Base primitives — build once, use everywhere:
- `Button` (primary monochrome / secondary / ghost / danger-solid / icon; sizes sm/md/lg; loading spinner swaps icon, label stays)
- `IconButton`, `Input`, `SearchField`, `Textarea` (auto-grow), `Switch`, `Checkbox`, `Chip` / `Pill` / `PhaseChip`, `StatusDot`, `Eyebrow`, `Kbd`, `Tooltip`, `Popover`, `ConfirmPopover`, `Toast` (bottom-left of center, 1 max, auto 4s, `*/tint` + `*/line` + icon)
- `Callout` (`tone: important|warning|danger|good`, props icon, eyebrow, title?, children, action?)
- `Card`, `AccordionSection`, `Stepper`
- `ToolCallCard` (collapsed/expanded/running/failed)
- `GateCard`, `ConsentCard`, `DeliveryCard`, `BriefCard`
- `AttachmentTile`, `DropCurtain`, `Wordmark`, `MessageList`, `Composer`, `Sidebar`, `StudioPanel`, `TopBar`
- Onboarding: `OnboardingShell`, `StepProgress`, `ScanRow`, `PermissionRow`, `SpotlightOverlay`, `TourTooltip`

Toast tones follow the same semantic contract (blue = action done/info, green = success, yellow = warning, red = error, cyan never).

---

## 7. Accessibility & keyboard

- Focus visible everywhere: 2px `blue/fg` ring, 2px offset (use `outline`, not glow).
- Text contrast: all body/meta tokens ≥ 4.5:1 on their surface (verified: dark `#FFFFFF` 19.0, `#A6A6AE` 7.9, `#7C7C86` 4.6; light `#1D1C1A` 16.6, `#5C5A55` 6.7, `#76736C` 4.6; accent `fg` values ≥ 4.9:1).
- Colour never sole carrier: pair with icon + text.
- Hit targets ≥ 28px (32px on touch-capable).
- Shortcuts (rendered platform-specifically: `⌘` on macOS, `Ctrl+` on Windows/Linux everywhere they appear — labels, tooltips, palette): `⌘N` new project · `⌘K` search/palette · `⌘B` sidebar · `⌘\` right panel · `⌘O` show thinking · `⌘,` settings · `Enter` send · `Shift+Enter` newline · `Esc` dismiss overlay/popover.
- Reduced motion honoured globally. Screen-reader labels on every icon button; callouts use `role="status"` (good/warn) or `role="alert"` (danger); gate/consent cards use `role="region"` + `aria-labelledby`.

---

## 8. What the backend must expose for this UI (hand-off to builder)

Existing tools cover preflight, consent, project state, QA log. Missing pieces the shell must provide or the backend must add:

1. `list_projects` (or a documented directory read): slug, title, phase, updated_at, last artifact thumbnail.
2. **Job model**: `job_id`, progress `%`, current step label, cancel — heavy renders currently block the MCP request.
3. **Streaming events**: tool start/end, assistant text deltas, callouts, phase changes.
4. **Asset access**: a local media protocol / static route so the webview can load `projects/<slug>/inputs|preview|outputs` images & video (with proxy/transcode for ProRes/HEVC previews).
5. **Per-server status** for the 8 MCP servers (running/idle/error) and exposed tool counts.
6. **File ingestion**: move/copy dropped files into `projects/<slug>/inputs/` + return thumbnails/durations.
7. **Thumbnails** for project files and outputs (image frame, video first-frame, audio waveform).

Mock data for any of these is fine for the sketch; flag every mocked field with a `MOCK` comment so implementation can wire it.
