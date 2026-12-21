# CoEdit marketing website

Static marketing site for CoEdit Studio. The copy reflects the current source tree (`v0.7.0-beta.1` in final testing, with CoEdit Brain v1, the direct fast-lane and faster startup) while the download buttons serve the latest published public beta (`v0.5.0-beta.1`). No build step, no dependencies, no external requests — just two HTML pages, one stylesheet, one progressive-enhancement script (theme switcher, scroll reveals, copy helper, OS detection), local fonts and real product screenshots.

## Files

- `index.html` — home page with hero, what it is, how it works (intake → Brain plan & script → Approve & Build → Vision QA), capabilities, app showcase, beta pros/cons, FAQ and download CTA.
- `downloads.html` — platform page. Detects macOS / Windows / Linux and puts the matching public beta build in the big featured card, with the other platforms below.
- `styles.css` — editorial monochrome design system matching the desktop app.
- `script.js` — OS detection + release link wiring.
- `assets/fonts/` — bundled Archivo Black, Inter Tight and JetBrains Mono WOFF2 files (OFL licenses included).
- `assets/screens/` — real CoEdit Studio screenshots in dark and light themes.

## Preview locally

```sh
python3 -m http.server 4173 --directory apps/coedit-website
# open http://localhost:4173/
```

## Updating download links

Open `script.js` and edit the `DOWNLOADS` map at the top:

```js
const DOWNLOADS = {
  mac: "https://.../CoEdit-mac.dmg",
  win: "https://.../CoEdit-Setup.exe",
  linux: "https://.../CoEdit.AppImage",
};
```

They currently point at the latest published GitHub release (`v0.5.0-beta.1`). When the `v0.7.0-beta.1` release is published, swap those three URLs and update the version labels on `downloads.html` and `index.html`. If a value is left empty, the download button shows a friendly "link is being prepared" note instead of navigating to an empty link.
