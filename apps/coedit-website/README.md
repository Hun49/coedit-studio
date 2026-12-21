# CoEdit marketing website

Static marketing site for CoEdit Studio (`v0.6.0-beta.2`). No build step, no dependencies, no external requests — just two HTML pages, one stylesheet, one progressive-enhancement script (theme switcher, scroll reveals, copy helper, OS detection), local fonts and real product screenshots.

## Files

- `index.html` — home page with hero, what it is, how it works, capabilities, app showcase, beta pros/cons, FAQ and download CTA.
- `downloads.html` — platform page. Detects macOS / Windows / Linux and puts the matching build in the big featured card, with the other platforms below.
- `styles.css` — editorial monochrome design system matching the desktop app.
- `script.js` — OS detection + release link wiring.
- `assets/fonts/` — bundled Archivo Black, Inter Tight and JetBrains Mono WOFF2 files (OFL licenses included).
- `assets/screens/` — real CoEdit Studio screenshots in dark and light themes.

## Preview locally

```sh
python3 -m http.server 4173 --directory apps/coedit-website
# open http://localhost:4173/
```

## Adding real download links

Open `script.js` and fill in the `DOWNLOADS` map at the top:

```js
const DOWNLOADS = {
  mac: "https://.../CoEdit-mac.dmg",
  win: "https://.../CoEdit-Setup.exe",
  linux: "https://.../CoEdit.AppImage",
};
```

Until those are filled, the download buttons show a friendly "links are being finalized" note instead of navigating to an empty link.
