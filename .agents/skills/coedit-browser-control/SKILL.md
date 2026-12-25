---
name: coedit-browser-control
description: Runtime-adaptive browser automation router enabling CoEdit agents to control web creative apps (Figma, Canva, Penpot, CapCut Web, asset downloads) via OpenCode browse MCP, Antigravity chrome-devtools, or playwright-cli.
---

# CoEdit Adaptive Browser Control

When a creative workflow lives in a web application (Canva, Figma Web, Penpot, CapCut Web, Google Fonts, stock asset portals, or web UI preview capture), route browser actions through the **active host CLI agent's own browser stack**.

## Runtime Auto-Selection

1. Call `inspect_browser_capabilities` (from `coedit-bootstrap`) or inspect preflight `browser` output first.
2. **Route dynamically by active CLI runtime**:
   - **CoEdit Fast Persistent CDP (`browser_session_action`)**: Best for `< 1s` direct file uploads (`action="upload_file"` via CDP `DOM.setFileInputFiles`), keeping signed-in web editor sessions (CapCut Web, Canva, Figma Web) inside `~/.coedit/browser_profile` or an active Chrome debug port, and avoiding slow Finder/Explorer file pickers. When editing in a web tool, prefer already pre-processed clips/proxies from `working/ingest/`.
   - **Antigravity (`agy`)**: Pair with the **`chrome-devtools` MCP** and load the bundled `chrome-devtools` skill for structured DOM snapshots, clicks, network checks, and screenshots.
   - **OpenCode (`opencode`)**: Prefer OpenCode's native **`browse` MCP** (`browse mcp`) alongside `browser_session_action`.
   - **Claude Code / Cursor / Codex / CLI fallback**: Prefer **`playwright-cli`** skill (`playwright-cli`), `browser_session_action`, or `chrome-devtools` MCP if configured in `.mcp.json`.
   - **Single-frame / Motion HTML Rendering**: Prefer headless `render_html_motion_frames` (`coedit-genai`) over interactive browser control whenever rendering local HTML/CSS/SVG assets.

## Safety, Privacy & Consent Rules

- **User Consent Required**: Ask the user cleanly before opening or driving interactive web apps in a browser window (`record_user_consent` with `"browser"` or the target web app).
- **Zero Credential Harvesting & Login Pause**: Never ask users to paste third-party website passwords into chat, and never bypass login gates or CAPTCHAs/anti-bot challenges. If sign-in or 2FA is needed, open/navigate to the page and pause for the human to sign in directly.
- **Visual Verification**: Capture/save screenshots into `projects/<slug>/working/` and inspect with `coedit-vision` (`inspect_image_metrics`) after important web UI actions.
