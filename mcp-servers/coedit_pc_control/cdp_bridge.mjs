#!/usr/bin/env node
/**
 * CoEdit Persistent Chrome CDP Bridge
 *
 * Attaches to an existing Chromium remote-debugging port OR launches Chrome/Brave/Edge
 * using CoEdit's persistent profile (`~/.coedit/browser_profile`) so sign-ins remain saved
 * across sessions and uploads run directly via CDP DOM.setFileInputFiles (< 1s, zero OS pickers).
 */
import { spawn } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

const COEDIT_HOME = path.join(os.homedir(), ".coedit");
const CDP_STATE_FILE = path.join(COEDIT_HOME, "browser_cdp.json");
const DEFAULT_PROFILE_DIR = process.env.COEDIT_BROWSER_PROFILE_DIR || path.join(COEDIT_HOME, "browser_profile");
const DEFAULT_CDP_PORT = 9229;

function findBrowserBinary() {
  if (process.env.COEDIT_BROWSER_BIN && existsSync(process.env.COEDIT_BROWSER_BIN)) {
    return process.env.COEDIT_BROWSER_BIN;
  }
  const candidates =
    process.platform === "darwin"
      ? [
          "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
          "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
          "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
          "/Applications/Chromium.app/Contents/MacOS/Chromium",
        ]
      : process.platform === "win32"
      ? [
          path.join(process.env.ProgramFiles || "C:\\Program Files", "Google\\Chrome\\Application\\chrome.exe"),
          path.join(process.env["ProgramFiles(x86)"] || "C:\\Program Files (x86)", "Google\\Chrome\\Application\\chrome.exe"),
          path.join(process.env.LOCALAPPDATA || "", "Google\\Chrome\\Application\\chrome.exe"),
          path.join(process.env.ProgramFiles || "C:\\Program Files", "Microsoft\\Edge\\Application\\msedge.exe"),
          path.join(process.env.ProgramFiles || "C:\\Program Files", "BraveSoftware\\Brave-Browser\\Application\\brave.exe"),
        ]
      : ["/usr/bin/google-chrome", "/usr/bin/chromium", "/usr/bin/chromium-browser"];

  return candidates.find((p) => p && existsSync(p)) || null;
}

async function fetchJson(url, timeoutMs = 800) {
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const r = await fetch(url, { signal: ac.signal });
    if (!r.ok) return null;
    return await r.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

async function listCdpPages(port) {
  const list = await fetchJson(`http://127.0.0.1:${port}/json/list`, 900);
  if (!Array.isArray(list)) return [];
  return list
    .filter((t) => t && t.type === "page" && t.webSocketDebuggerUrl)
    .map((t) => ({
      id: t.id,
      title: t.title || "",
      url: t.url || "",
      wsUrl: t.webSocketDebuggerUrl,
    }));
}

async function discoverExistingPort(preferredPort = 0) {
  if (preferredPort > 0) {
    const ver = await fetchJson(`http://127.0.0.1:${preferredPort}/json/version`, 550);
    if (ver && ver.webSocketDebuggerUrl) {
      return { port: preferredPort, version: ver };
    }
    return null;
  }
  const ports = [];
  if (existsSync(CDP_STATE_FILE)) {
    try {
      const saved = JSON.parse(readFileSync(CDP_STATE_FILE, "utf8"));
      if (Number(saved?.port) > 0) ports.push(Number(saved.port));
    } catch {}
  }
  ports.push(DEFAULT_CDP_PORT, 9222, 9681, 9333);
  for (const p of [...new Set(ports)]) {
    const ver = await fetchJson(`http://127.0.0.1:${p}/json/version`, 550);
    if (ver && ver.webSocketDebuggerUrl) {
      return { port: p, version: ver };
    }
  }
  return null;
}

async function ensureCdpBrowser({ port = 0, headless = false, launchIfMissing = true } = {}) {
  const existing = await discoverExistingPort(port);
  if (existing) {
    return {
      ok: true,
      port: existing.port,
      wsBrowserUrl: existing.version.webSocketDebuggerUrl || "",
      browser: existing.version.Browser || "Chromium",
      profileDir: DEFAULT_PROFILE_DIR,
      launched: false,
    };
  }
  if (!launchIfMissing) {
    return { ok: false, error: "cdp_browser_not_running" };
  }
  const bin = findBrowserBinary();
  if (!bin) {
    return { ok: false, error: "chrome_binary_not_found" };
  }
  const targetPort = port > 0 ? port : DEFAULT_CDP_PORT;
  mkdirSync(DEFAULT_PROFILE_DIR, { recursive: true });
  const args = [
    `--remote-debugging-port=${targetPort}`,
    `--user-data-dir=${DEFAULT_PROFILE_DIR}`,
    "--no-first-run",
    "--no-default-browser-check",
    "--disable-background-timer-throttling",
    ...(headless ? ["--headless=new", "--disable-gpu"] : []),
    "about:blank",
  ];
  const child = spawn(bin, args, {
    detached: true,
    stdio: "ignore",
    windowsHide: Boolean(headless),
  });
  child.unref();

  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline) {
    const ver = await fetchJson(`http://127.0.0.1:${targetPort}/json/version`, 500);
    if (ver && ver.webSocketDebuggerUrl) {
      mkdirSync(COEDIT_HOME, { recursive: true });
      writeFileSync(
        CDP_STATE_FILE,
        JSON.stringify({
          port: targetPort,
          pid: child.pid,
          browser: ver.Browser || path.basename(bin),
          profileDir: DEFAULT_PROFILE_DIR,
          updatedAtMs: Date.now(),
        }) + "\n",
        "utf8"
      );
      return {
        ok: true,
        port: targetPort,
        wsBrowserUrl: ver.webSocketDebuggerUrl || "",
        browser: ver.Browser || path.basename(bin),
        profileDir: DEFAULT_PROFILE_DIR,
        launched: true,
      };
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  return { ok: false, error: "cdp_launch_timeout", port: targetPort, browserExecutable: bin };
}

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
  }

  async connect() {
    const WsImpl = globalThis.WebSocket || (await import("ws")).WebSocket;
    return await new Promise((resolve, reject) => {
      const ws = new WsImpl(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => reject(new Error("cdp_ws_connect_timeout")), 5000);
      const onOpen = () => {
        clearTimeout(timer);
        resolve();
      };
      const onErr = (err) => {
        clearTimeout(timer);
        reject(new Error(err?.message || "cdp_ws_error"));
      };
      const onMsg = (ev) => {
        const raw = typeof ev.data === "string" ? ev.data : ev.data?.toString?.() || "";
        try {
          const msg = JSON.parse(raw);
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || "cdp_rpc_error"));
            else p.resolve(msg.result || {});
          }
        } catch {}
      };
      if (typeof ws.addEventListener === "function") {
        ws.addEventListener("open", onOpen, { once: true });
        ws.addEventListener("error", onErr, { once: true });
        ws.addEventListener("message", onMsg);
      } else {
        ws.once("open", onOpen);
        ws.once("error", onErr);
        ws.on("message", (buf) => onMsg({ data: buf.toString("utf8") }));
      }
    });
  }

  send(method, params = {}, timeoutMs = 10_000) {
    return new Promise((resolve, reject) => {
      const id = this.nextId++;
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`cdp_timeout:${method}`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  close() {
    for (const [, p] of this.pending) clearTimeout(p.timer);
    this.pending.clear();
    try {
      this.ws?.close();
    } catch {}
  }
}

async function resolvePageTarget(port, urlMatch = "") {
  const pages = await listCdpPages(port);
  if (!pages.length) return null;
  if (urlMatch) {
    const low = urlMatch.toLowerCase();
    const hit = pages.find((p) => p.url.toLowerCase().includes(low) || p.title.toLowerCase().includes(low));
    if (hit) return hit;
  }
  return pages.find((p) => !p.url.startsWith("devtools://")) || pages[0];
}

async function evalJs(cdp, expression) {
  const res = await cdp.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res?.exceptionDetails) {
    throw new Error(res.exceptionDetails.text || "page_eval_failed");
  }
  return res?.result?.value;
}

async function handleAction(req) {
  const t0 = Date.now();
  const action = String(req.action || "status").trim();
  const reqPort = Number(req.port || 0) || 0;
  const headless = Boolean(req.headless);
  const timeoutMs = Math.max(1000, Math.round(Number(req.timeout_sec || 15) * 1000));

  if (action === "status" || action === "list_tabs") {
    const found = await discoverExistingPort(reqPort);
    if (!found) {
      return {
        ok: true,
        connected: false,
        profileDir: DEFAULT_PROFILE_DIR,
        browserBinary: findBrowserBinary(),
        pages: [],
      };
    }
    const pages = await listCdpPages(found.port);
    return {
      ok: true,
      connected: true,
      port: found.port,
      browser: found.version.Browser || "Chromium",
      profileDir: DEFAULT_PROFILE_DIR,
      pagesCount: pages.length,
      pages: pages.map(({ id, title, url }) => ({ id, title, url })),
    };
  }

  if (action === "open_url") {
    const targetUrl = String(req.url || "").trim();
    if (!targetUrl) return { ok: false, error: "url_required" };
    if (!/^(?:https?:\/\/|file:\/\/|about:)/i.test(targetUrl)) {
      return { ok: false, error: "unsupported_url_scheme", url: targetUrl };
    }
  } else if (action === "upload_file") {
    const rawFile = String(req.file_path || "").trim();
    if (!rawFile) return { ok: false, error: "file_path_required" };
    const absFile = path.resolve(rawFile.replace(/^~(?=$|[\\/])/, os.homedir()));
    if (!existsSync(absFile)) return { ok: false, error: "file_not_found", file_path: rawFile };
    if (lstatSync(absFile).isSymbolicLink()) return { ok: false, error: "unsafe_symlink", file_path: rawFile };
  } else if (action === "click_text") {
    if (!String(req.text || "").trim()) return { ok: false, error: "text_required" };
  } else if (action === "wait_selector") {
    if (!String(req.selector || "").trim() && !String(req.text || "").trim()) {
      return { ok: false, error: "selector_or_text_required" };
    }
  } else if (action === "screenshot") {
    const outPng = String(req.screenshot_png || "").trim();
    if (!outPng) return { ok: false, error: "screenshot_png_required" };
    const absOut = path.resolve(outPng.replace(/^~(?=$|[\\/])/, os.homedir()));
    if (existsSync(absOut) && lstatSync(absOut).isSymbolicLink()) {
      return { ok: false, error: "unsafe_symlink", screenshot_png: outPng };
    }
  }

  const conn = await ensureCdpBrowser({ port: reqPort, headless, launchIfMissing: true });
  if (!conn.ok) return conn;

  if (action === "open_url") {
    const targetUrl = String(req.url || "").trim();
    let pages = await listCdpPages(conn.port);
    const lowUrl = targetUrl.toLowerCase();
    let page = pages.find((p) => p.url.toLowerCase() === lowUrl || p.url.toLowerCase().startsWith(lowUrl));
    let needsNav = false;

    if (!page) {
      const blank = pages.find((p) => p.url === "about:blank");
      if (blank) {
        page = blank;
        needsNav = targetUrl !== "about:blank";
      }
    }

    if (!page && conn.wsBrowserUrl) {
      const bCdp = new CdpSession(conn.wsBrowserUrl);
      try {
        await bCdp.connect();
        const created = await bCdp.send("Target.createTarget", { url: targetUrl }, 5000);
        if (created?.targetId) {
          for (let attempt = 0; attempt < 15; attempt++) {
            pages = await listCdpPages(conn.port);
            const hit = pages.find((p) => p.id === created.targetId);
            if (hit) {
              page = hit;
              break;
            }
            await new Promise((r) => setTimeout(r, 80));
          }
        }
      } catch {
      } finally {
        bCdp.close();
      }
    }

    if (!page) {
      // Chromium 115+ / 159 uses PUT for /json/new
      const ac = new AbortController();
      const timer = setTimeout(() => ac.abort(), 3000);
      try {
        const resp = await fetch(`http://127.0.0.1:${conn.port}/json/new?${encodeURIComponent(targetUrl)}`, {
          method: "PUT",
          signal: ac.signal,
        });
        if (resp.ok) {
          const created = await resp.json().catch(() => null);
          if (created?.webSocketDebuggerUrl) {
            page = {
              id: created.id,
              title: created.title || "",
              url: created.url || targetUrl,
              wsUrl: created.webSocketDebuggerUrl,
            };
          }
        }
      } catch {
      } finally {
        clearTimeout(timer);
      }
    }

    if (!page) {
      pages = await listCdpPages(conn.port);
      page = pages[0];
      if (page && page.url.toLowerCase() !== lowUrl) {
        needsNav = true;
      }
    }
    if (!page) return { ok: false, error: "open_tab_failed" };

    const cdp = new CdpSession(page.wsUrl);
    await cdp.connect();
    try {
      await cdp.send("Page.enable").catch(() => {});
      await cdp.send("Runtime.enable");
      if (needsNav) {
        await cdp.send("Page.navigate", { url: targetUrl });
      }
      await cdp.send("Page.bringToFront").catch(() => {});
      const deadline = Date.now() + timeoutMs;
      let ready = false;
      let title = "";
      let curUrl = page.url || targetUrl;
      while (Date.now() < deadline) {
        const info = await evalJs(
          cdp,
          `({ readyState: document.readyState, title: document.title || "", url: location.href || "" })`
        ).catch(() => null);
        if (info) {
          title = info.title || "";
          curUrl = info.url || curUrl;
          const urlMatches = targetUrl === "about:blank" || (curUrl && curUrl !== "about:blank");
          if ((info.readyState === "interactive" || info.readyState === "complete") && urlMatches) {
            ready = true;
            break;
          }
        }
        await new Promise((r) => setTimeout(r, 120));
      }
      return {
        ok: true,
        port: conn.port,
        launched: conn.launched,
        ready,
        targetId: page.id,
        url: curUrl,
        title,
        elapsed_ms: Date.now() - t0,
      };
    } finally {
      cdp.close();
    }
  }

  const page = await resolvePageTarget(conn.port, String(req.url || ""));
  if (!page) return { ok: false, error: "no_browser_tab_open" };
  const cdp = new CdpSession(page.wsUrl);
  await cdp.connect();

  try {
    if (action === "upload_file") {
      const rawFile = String(req.file_path || "").trim();
      if (!rawFile) return { ok: false, error: "file_path_required" };
      const absFile = path.resolve(rawFile.replace(/^~(?=$|[\\/])/, os.homedir()));
      if (!existsSync(absFile)) return { ok: false, error: "file_not_found", file_path: rawFile };
      if (lstatSync(absFile).isSymbolicLink()) return { ok: false, error: "unsafe_symlink", file_path: rawFile };
      const realFile = realpathSync(absFile);
      const selector = String(req.selector || 'input[type="file"]').trim() || 'input[type="file"]';

      await cdp.send("DOM.enable");
      await cdp.send("Runtime.enable");
      // Search main document + shadow DOMs safely
      const evalHit = await cdp.send("Runtime.evaluate", {
        expression: `(() => {
          function findInput(root) {
            const direct = root.querySelector(${JSON.stringify(selector)}) || root.querySelector('input[type="file"]');
            if (direct) return direct;
            for (const el of root.querySelectorAll('*')) {
              if (el.shadowRoot) {
                const sub = findInput(el.shadowRoot);
                if (sub) return sub;
              }
            }
            return null;
          }
          return findInput(document);
        })()`,
        returnByValue: false,
      });

      const objectId = evalHit?.result?.objectId;
      if (!objectId) {
        return { ok: false, error: "file_input_not_found", selector, url: page.url };
      }
      await cdp.send("DOM.setFileInputFiles", {
        files: [realFile],
        objectId,
      });
      await cdp.send("Runtime.callFunctionOn", {
        objectId,
        functionDeclaration: `function() {
          this.dispatchEvent(new Event('input', { bubbles: true }));
          this.dispatchEvent(new Event('change', { bubbles: true }));
          return { name: this.files?.[0]?.name || '', count: this.files?.length || 0 };
        }`,
        returnByValue: true,
      });
      return {
        ok: true,
        port: conn.port,
        url: page.url,
        selector,
        file_path: realFile,
        elapsed_ms: Date.now() - t0,
      };
    }

    if (action === "click_text") {
      const textQuery = String(req.text || "").trim();
      if (!textQuery) return { ok: false, error: "text_required" };
      await cdp.send("Runtime.enable");
      const targetInfo = await evalJs(
        cdp,
        `(() => {
          const q = ${JSON.stringify(textQuery.toLowerCase())};
          const cand = Array.from(document.querySelectorAll('button,[role="button"],a,label,[tabindex]'));
          const hit = cand.find((el) => {
            const r = el.getBoundingClientRect();
            if (r.width <= 4 || r.height <= 4) return false;
            const label = ((el.innerText || el.textContent || '') + ' ' + (el.getAttribute('aria-label') || '')).trim().toLowerCase();
            return label.includes(q);
          });
          if (!hit) return null;
          hit.scrollIntoView({ block: 'center', inline: 'center' });
          const r = hit.getBoundingClientRect();
          return {
            tag: hit.tagName.toLowerCase(),
            text: (hit.innerText || hit.getAttribute('aria-label') || '').trim().slice(0, 80),
            cx: Math.round(r.left + r.width / 2),
            cy: Math.round(r.top + r.height / 2),
          };
        })()`
      );
      if (!targetInfo) {
        return { ok: false, error: "element_not_found", text: textQuery, url: page.url };
      }
      await cdp.send("Input.dispatchMouseEvent", { type: "mousePressed", x: targetInfo.cx, y: targetInfo.cy, button: "left", clickCount: 1 });
      await cdp.send("Input.dispatchMouseEvent", { type: "mouseReleased", x: targetInfo.cx, y: targetInfo.cy, button: "left", clickCount: 1 });
      return {
        ok: true,
        port: conn.port,
        url: page.url,
        clicked: targetInfo,
        elapsed_ms: Date.now() - t0,
      };
    }

    if (action === "inspect_dom") {
      await cdp.send("Runtime.enable");
      const dom = await evalJs(
        cdp,
        `(() => {
          const els = Array.from(document.querySelectorAll('button,[role="button"],a,input,textarea,select'));
          const nodes = [];
          for (const el of els) {
            const r = el.getBoundingClientRect();
            if (r.width <= 2 || r.height <= 2) {
              if (!(el.tagName === 'INPUT' && el.type === 'file')) continue;
            }
            nodes.push({
              tag: el.tagName.toLowerCase(),
              type: el.getAttribute('type') || '',
              role: el.getAttribute('role') || '',
              text: (el.innerText || el.value || el.getAttribute('aria-label') || el.getAttribute('placeholder') || '').trim().slice(0, 80),
              rect: [Math.round(r.left), Math.round(r.top), Math.round(r.width), Math.round(r.height)],
            });
            if (nodes.length >= 60) break;
          }
          return { title: document.title || '', url: location.href || '', readyState: document.readyState, nodes };
        })()`
      );
      return { ok: true, port: conn.port, ...dom, elapsed_ms: Date.now() - t0 };
    }

    if (action === "wait_selector") {
      const selector = String(req.selector || "").trim();
      const textQuery = String(req.text || "").trim().toLowerCase();
      if (!selector && !textQuery) return { ok: false, error: "selector_or_text_required" };
      await cdp.send("Runtime.enable");
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        const hit = await evalJs(
          cdp,
          `(() => {
            const sel = ${JSON.stringify(selector)};
            const txt = ${JSON.stringify(textQuery)};
            if (sel && document.querySelector(sel)) return { found: true, by: 'selector' };
            if (txt && (document.body?.innerText || '').toLowerCase().includes(txt)) return { found: true, by: 'text' };
            return null;
          })()`
        ).catch(() => null);
        if (hit) {
          return { ok: true, port: conn.port, url: page.url, ...hit, elapsed_ms: Date.now() - t0 };
        }
        await new Promise((r) => setTimeout(r, 150));
      }
      return { ok: false, error: "wait_selector_timeout", selector, text: req.text || "", url: page.url };
    }

    if (action === "screenshot") {
      const outPng = String(req.screenshot_png || "").trim();
      if (!outPng) return { ok: false, error: "screenshot_png_required" };
      const absOut = path.resolve(outPng.replace(/^~(?=$|[\\/])/, os.homedir()));
      if (existsSync(absOut) && lstatSync(absOut).isSymbolicLink()) {
        return { ok: false, error: "unsafe_symlink", screenshot_png: outPng };
      }
      mkdirSync(path.dirname(absOut), { recursive: true });
      const shot = await cdp.send("Page.captureScreenshot", { format: "png" }, 15_000);
      if (!shot?.data) return { ok: false, error: "cdp_screenshot_failed" };
      writeFileSync(absOut, Buffer.from(shot.data, "base64"));
      return { ok: true, port: conn.port, url: page.url, screenshot_png: absOut, elapsed_ms: Date.now() - t0 };
    }

    return { ok: false, error: "unsupported_browser_action", action };
  } finally {
    cdp.close();
  }
}

async function main() {
  const raw = process.argv[2] || "{}";
  try {
    const req = JSON.parse(raw);
    const out = await handleAction(req);
    process.stdout.write(JSON.stringify(out) + "\n");
  } catch (err) {
    process.stdout.write(JSON.stringify({ ok: false, error: err?.message || "cdp_bridge_error" }) + "\n");
    process.exitCode = 1;
  }
}

main();
