// CoEdit website — tiny static interactions only.

// Public beta installer links (latest published GitHub release: v0.5.0-beta.1).
// When the v0.7.0-beta.1 installers are published, swap these three URLs and the
// version labels on downloads.html. Leave a value empty to show the
// "link is being prepared" note instead of navigating.
const DOWNLOADS = {
  mac: "https://github.com/Hun49/coedit-studio/releases/download/v0.5.0-beta.1/CoEdit-0.5.0-beta.1-mac-arm64.dmg",
  win: "https://github.com/Hun49/coedit-studio/releases/download/v0.5.0-beta.1/CoEdit-0.5.0-beta.1-win-x64-setup.exe",
  linux: "https://github.com/Hun49/coedit-studio/releases/download/v0.5.0-beta.1/CoEdit-0.5.0-beta.1-linux-x86_64.AppImage",
};

const OS_INFO = {
  mac: { label: "macOS", note: "This is the build for your computer." },
  win: { label: "Windows", note: "This is the build for your computer." },
  linux: { label: "Linux", note: "This is the build for your computer." },
};

function detectOS() {
  const ua = String(navigator.userAgent || "");
  const platform = String(navigator.userAgentData?.platform || navigator.platform || "").toLowerCase();
  const isTouchMac = /mac/i.test(platform) && Number(navigator.maxTouchPoints || 0) > 1;
  const isAndroid = /android/i.test(ua);
  const isMobile = isAndroid || /iphone|ipad|ipod/i.test(ua) || isTouchMac;

  if (isMobile) {
    return { key: null, label: "Mobile device", note: "Pick the build for your computer below." };
  }
  if (/mac|darwin/.test(platform) || /mac os x|macintosh/i.test(ua)) return { key: "mac", ...OS_INFO.mac };
  if (/win/.test(platform) || /windows/i.test(ua)) return { key: "win", ...OS_INFO.win };
  if (/linux|x11/.test(platform) || /linux/i.test(ua)) return { key: "linux", ...OS_INFO.linux };
  return { key: null, label: "Desktop computer", note: "Pick the build for your computer below." };
}

function wireDownloads() {
  const grid = document.getElementById("downloadGrid");
  if (!grid) return;

  const cards = Array.from(grid.querySelectorAll(".os-card"));
  const detected = detectOS();
  const detectedOs = document.getElementById("detectedOs");
  const detectedNote = document.getElementById("detectedNote");
  const downloadNote = document.getElementById("downloadNote");

  if (detectedOs) detectedOs.textContent = detected.label;
  if (detectedNote) detectedNote.textContent = detected.note;

  cards.forEach((card) => {
    const key = card.dataset.os;
    const link = card.querySelector("[data-download]");
    if (link && DOWNLOADS[key]) link.setAttribute("href", DOWNLOADS[key]);
  });

  if (detected.key) {
    const target = cards.find((card) => card.dataset.os === detected.key);
    if (target) {
      cards.forEach((card) => card.classList.remove("is-featured"));
      target.classList.add("is-featured");
      grid.prepend(target);
      if (downloadNote) downloadNote.textContent = "";
    }
  } else if (downloadNote) {
    downloadNote.textContent = "";
  }

  grid.addEventListener("click", (event) => {
    const link = event.target.closest("[data-download]");
    if (!link) return;
    const key = link.dataset.download;
    if (!DOWNLOADS[key]) {
      event.preventDefault();
      const label = OS_INFO[key]?.label || key;
      if (downloadNote) {
        downloadNote.textContent = `${label} installer link is being prepared — run from source instead or paste your release URL into DOWNLOADS.${key}.`;
      }
    }
  });
}

function swapScreenTheme(img, screenName, theme) {
  if (!img) return;
  const targetSrc = `./assets/screens/app-${screenName}-${theme}.png`;
  if (img.getAttribute("src") === targetSrc) return;
  img.classList.add("is-swapping");
  img.setAttribute("src", targetSrc);
  const done = () => img.classList.remove("is-swapping");
  if (img.complete) requestAnimationFrame(done);
  else img.addEventListener("load", done, { once: true });
}

function wireThemeSwitchers() {
  const heroBtns = Array.from(document.querySelectorAll("[data-hero-theme]"));
  const heroImg = document.getElementById("heroShotImg");
  if (heroBtns.length && heroImg) {
    heroBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const theme = btn.dataset.heroTheme === "light" ? "light" : "dark";
        heroBtns.forEach((b) => {
          const active = b === btn;
          b.classList.toggle("is-active", active);
          b.setAttribute("aria-pressed", String(active));
        });
        swapScreenTheme(heroImg, "home", theme);
      });
    });
  }

  const showcaseBtns = Array.from(document.querySelectorAll("[data-showcase-theme]"));
  const shots = Array.from(document.querySelectorAll("[data-shot]"));
  if (showcaseBtns.length && shots.length) {
    showcaseBtns.forEach((btn) => {
      btn.addEventListener("click", () => {
        const theme = btn.dataset.showcaseTheme === "light" ? "light" : "dark";
        showcaseBtns.forEach((b) => {
          const active = b === btn;
          b.classList.toggle("is-active", active);
          b.setAttribute("aria-pressed", String(active));
        });
        shots.forEach((img) => swapScreenTheme(img, img.dataset.shot, theme));
      });
    });
  }
}

function wireCopyQuickstart() {
  const btn = document.getElementById("copyQuickstartBtn");
  const codeEl = document.getElementById("quickstartCode");
  if (!btn || !codeEl) return;
  btn.addEventListener("click", async () => {
    const txt = codeEl.textContent?.trim() || "";
    if (!txt) return;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(txt);
      } else {
        const ta = document.createElement("textarea");
        ta.value = txt;
        ta.style.position = "fixed";
        ta.style.opacity = "0";
        document.body.appendChild(ta);
        ta.select();
        document.execCommand("copy");
        ta.remove();
      }
      const prev = btn.textContent;
      btn.textContent = "Copied";
      btn.classList.add("is-copied");
      setTimeout(() => {
        btn.textContent = prev;
        btn.classList.remove("is-copied");
      }, 1500);
    } catch {}
  });
}

function wireScrollReveals() {
  const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)")?.matches;
  const targets = Array.from(document.querySelectorAll(".cap, .shot, .os-card"));
  if (!targets.length || reduced || typeof IntersectionObserver !== "function") return;
  document.documentElement.classList.add("has-motion");

  const revealVisible = () => {
    const cutoff = window.innerHeight + 100;
    for (const el of targets) {
      if (el.classList.contains("is-visible")) continue;
      const rect = el.getBoundingClientRect();
      if (rect.top <= cutoff) {
        el.classList.add("is-visible");
      }
    }
  };

  const io = new IntersectionObserver(
    (entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting || entry.boundingClientRect.top <= window.innerHeight) {
          entry.target.classList.add("is-visible");
          io.unobserve(entry.target);
        }
      }
    },
    { threshold: 0.01, rootMargin: "0px 0px 100px 0px" }
  );

  targets.forEach((el, idx) => {
    el.classList.add("reveal-item");
    el.style.setProperty("--reveal-delay", `${Math.min(idx % 3, 2) * 45}ms`);
    io.observe(el);
  });

  revealVisible();
  window.addEventListener("scroll", revealVisible, { passive: true });
}

wireDownloads();
wireThemeSwitchers();
wireCopyQuickstart();
wireScrollReveals();
