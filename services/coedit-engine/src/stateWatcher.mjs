import { existsSync, mkdirSync, readdirSync, watch } from "node:fs";
import path from "node:path";

const WATCHED_PROJECT_BUCKETS = new Set(["inputs", "preview", "outputs"]);

export function startStateWatcher(coeditRoot, onEvent, { forceNonRecursive = false } = {}) {
  const watchers = new Map();
  const pendingTimers = new Map();
  const pollTimers = new Set();

  const debounceEmit = (key, fn, delayMs = 85) => {
    if (pendingTimers.has(key)) {
      clearTimeout(pendingTimers.get(key));
    }
    const timer = setTimeout(() => {
      pendingTimers.delete(key);
      fn();
    }, delayMs);
    pendingTimers.set(key, timer);
  };

  const coeditDir = path.join(coeditRoot, ".coedit");
  const projectsDir = path.join(coeditRoot, "projects");
  mkdirSync(coeditDir, { recursive: true });
  mkdirSync(projectsDir, { recursive: true });

  const knownProjectDirs = new Set();
  try {
    for (const ent of readdirSync(projectsDir, { withFileTypes: true })) {
      if (ent.isDirectory() && !ent.name.startsWith(".")) {
        knownProjectDirs.add(ent.name);
      }
    }
  } catch {}

  const attachSingle = (targetDir, cb) => {
    if (watchers.has(targetDir) || !existsSync(targetDir)) return;
    try {
      const w = watch(targetDir, (eventType, fname) => cb(eventType, fname));
      w.on("error", () => {
        watchers.delete(targetDir);
        try {
          w.close();
        } catch {}
      });
      watchers.set(targetDir, w);
    } catch {}
  };

  const watchProjectsTreeFallback = (handler) => {
    let initialScanDone = false;
    const scanDirEntries = (dir, prefix) => {
      try {
        for (const ent of readdirSync(dir, { withFileTypes: true })) {
          if (!ent.isDirectory()) {
            handler("rename", `${prefix}/${ent.name}`);
          }
        }
      } catch {}
    };

    const attachBucket = (slug, projDir, bucket) => {
      const bDir = path.join(projDir, bucket);
      if (!existsSync(bDir)) return;
      const isNew = !watchers.has(bDir);
      attachSingle(bDir, (ev, fname) => {
        handler(ev, fname ? `${slug}/${bucket}/${fname}` : `${slug}/${bucket}`);
      });
      if (isNew && initialScanDone) {
        scanDirEntries(bDir, `${slug}/${bucket}`);
      }
    };

    const syncBucketsForProject = (slug) => {
      if (!slug || slug.startsWith(".")) return;
      const projDir = path.join(projectsDir, slug);
      if (!existsSync(projDir)) return;
      const isNewProj = !watchers.has(projDir);
      attachSingle(projDir, (ev, fname) => {
        const clean = String(fname || "");
        if (WATCHED_PROJECT_BUCKETS.has(clean)) {
          attachBucket(slug, projDir, clean);
        } else {
          for (const bucket of WATCHED_PROJECT_BUCKETS) {
            attachBucket(slug, projDir, bucket);
          }
        }
        handler(ev, clean ? `${slug}/${clean}` : slug);
      });
      if (isNewProj && initialScanDone) {
        scanDirEntries(projDir, slug);
      }
      for (const bucket of WATCHED_PROJECT_BUCKETS) {
        attachBucket(slug, projDir, bucket);
      }
    };

    const rescanProjects = () => {
      try {
        for (const ent of readdirSync(projectsDir, { withFileTypes: true })) {
          if (ent.isDirectory() && !ent.name.startsWith(".")) {
            syncBucketsForProject(ent.name);
          }
        }
      } catch {}
    };

    attachSingle(projectsDir, (ev, fname) => {
      const name = String(fname || "");
      if (name && !name.startsWith(".") && existsSync(path.join(projectsDir, name))) {
        syncBucketsForProject(name);
      } else {
        rescanProjects();
      }
      handler(ev, fname);
    });
    rescanProjects();
    initialScanDone = true;
    const poll = setInterval(rescanProjects, 350);
    poll.unref?.();
    pollTimers.add(poll);
  };

  const safeWatch = (dir, handler, { isProjectsRoot = false } = {}) => {
    if (!existsSync(dir)) return;
    if (!forceNonRecursive) {
      try {
        const w = watch(dir, { recursive: true }, handler);
        w.on("error", () => {});
        watchers.set(`${dir}:recursive`, w);
        return;
      } catch {
        // Fallback non-recursive subdirectory tree watcher on platforms without recursive fs.watch
      }
    }
    if (isProjectsRoot) {
      watchProjectsTreeFallback(handler);
    } else {
      attachSingle(dir, handler);
    }
  };

  safeWatch(coeditDir, (_eventType, filename) => {
    const file = String(filename || "").replace(/\\/g, "/");
    const base = path.posix.basename(file);
    if (!base || /\.(tmp|part|mutex|bak)$/i.test(base) || base === ".coedit_hook_state.json") {
      return;
    }
    if (file.endsWith("ui_lock.json")) {
      debounceEmit("ui_lock", () => onEvent("ui_lock.updated", {}));
    } else if (file.endsWith("consent.json")) {
      debounceEmit("consent", () => onEvent("consent.updated", {}));
    } else if (file.endsWith("qa_state.json")) {
      debounceEmit("qa", () => onEvent("qa.updated", {}));
    } else if (file.endsWith("capability_requests.json") || file.endsWith("installed_capabilities.json")) {
      debounceEmit("capabilities", () => onEvent("capabilities.updated", {}));
    } else if (file.endsWith("preflight.json") || file.endsWith("workspace_profile.json")) {
      debounceEmit("tooling", () => onEvent("tooling.updated", {}));
    }
  });

  safeWatch(
    projectsDir,
    (_eventType, filename) => {
      const clean = String(filename || "").replace(/\\/g, "/");
      const parts = clean.split("/").filter(Boolean);
      const slug = parts[0];
      if (!slug || slug.startsWith(".")) return;
      const slugDir = path.join(projectsDir, slug);
      if (parts.length < 2) {
        if (existsSync(slugDir)) {
          knownProjectDirs.add(slug);
          return;
        }
        if (!knownProjectDirs.has(slug)) {
          return;
        }
        knownProjectDirs.delete(slug);
      } else {
        knownProjectDirs.add(slug);
      }
      const area = parts[1] || "state";
      const base = parts[parts.length - 1] || "";
      if (
        area === "working" ||
        area === "archive" ||
        (parts.length === 2 && WATCHED_PROJECT_BUCKETS.has(area)) ||
        base.startsWith(".") ||
        /\.(tmp|part|mutex|bak)$/i.test(base)
      ) {
        return;
      }
      debounceEmit(`proj:${slug}`, () => onEvent("project.updated", { slug, area }), 110);
    },
    { isProjectsRoot: true }
  );

  return {
    close() {
      for (const timer of pendingTimers.values()) clearTimeout(timer);
      pendingTimers.clear();
      for (const iv of pollTimers) clearInterval(iv);
      pollTimers.clear();
      for (const w of watchers.values()) {
        try {
          w.close();
        } catch {}
      }
      watchers.clear();
    },
  };
}
