import { existsSync } from "node:fs";
import { spawn } from "node:child_process";
import path from "node:path";
import { buildAugmentedEnv, resolveInside } from "./envPath.mjs";

const activeShellRuns = new Map();

export function runProjectShellCommand({
  coeditRoot,
  slug,
  commandLine,
  timeoutMs = 120_000,
  onData = () => {},
}) {
  const projectDir = resolveInside(path.join(coeditRoot, "projects"), slug);
  if (!projectDir || !existsSync(projectDir)) {
    return { ok: false, error: "project_not_found" };
  }
  const cmd = String(commandLine || "").trim();
  if (!cmd) {
    return { ok: false, error: "empty_command" };
  }

  const runId = `sh-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
  const env = buildAugmentedEnv({ COEDIT_ROOT: coeditRoot, COEDIT_PROJECT_DIR: projectDir });

  const isWin = process.platform === "win32";
  const shellExe = isWin ? "powershell.exe" : process.env.SHELL || "/bin/zsh";
  const shellArgs = isWin ? ["-NoProfile", "-Command", cmd] : ["-lc", cmd];

  const child = spawn(shellExe, shellArgs, {
    cwd: projectDir,
    env,
    detached: !isWin,
    stdio: ["ignore", "pipe", "pipe"],
    windowsHide: true,
  });

  activeShellRuns.set(runId, child);
  const timer = setTimeout(() => {
    try {
      child.kill("SIGTERM");
      const killTimer = setTimeout(() => {
        try {
          if (!child.killed) child.kill("SIGKILL");
        } catch {}
      }, 1500);
      killTimer.unref?.();
    } catch {}
    onData({ runId, stream: "system", chunk: "\n[Timed out]\n" });
  }, timeoutMs);

  const MAX_BUF = 256 * 1024;
  const appendCap = (cur, chunk) => {
    const next = cur + chunk;
    return next.length > MAX_BUF ? next.slice(-MAX_BUF) : next;
  };

  const done = new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (buf) => {
      const chunk = buf.toString("utf8");
      stdout = appendCap(stdout, chunk);
      onData({ runId, stream: "stdout", chunk });
    });
    child.stderr?.on("data", (buf) => {
      const chunk = buf.toString("utf8");
      stderr = appendCap(stderr, chunk);
      onData({ runId, stream: "stderr", chunk });
    });
    child.on("error", (err) => {
      clearTimeout(timer);
      activeShellRuns.delete(runId);
      resolve({ ok: false, runId, exitCode: 1, error: err.message, stdout, stderr });
    });
    child.on("close", (code) => {
      clearTimeout(timer);
      activeShellRuns.delete(runId);
      onData({ runId, stream: "exit", exitCode: code ?? 0 });
      resolve({ ok: (code ?? 1) === 0, runId, exitCode: code ?? 0, stdout, stderr });
    });
  });

  return { ok: true, runId, promise: done };
}

export function stopProjectShell(runId) {
  const child = activeShellRuns.get(runId);
  if (!child) return false;
  const terminateTree = (sig) => {
    if (process.platform !== "win32" && child.pid) {
      try {
        process.kill(-child.pid, sig);
        return;
      } catch {}
    }
    child.kill(sig);
  };
  try {
    terminateTree("SIGTERM");
    const kt = setTimeout(() => {
      try {
        if (!child.killed) terminateTree("SIGKILL");
      } catch {}
    }, 1500);
    kt.unref?.();
    return true;
  } catch {
    return false;
  }
}

export function stopAllProjectShells() {
  for (const runId of [...activeShellRuns.keys()]) {
    stopProjectShell(runId);
  }
}
