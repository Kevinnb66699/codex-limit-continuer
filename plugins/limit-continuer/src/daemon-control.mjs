import fs from "node:fs";
import path from "node:path";
import { spawn } from "node:child_process";
import { fileURLToPath } from "node:url";
import { getPaths, resolveCodexBin } from "./paths.mjs";
import { ensureStateDir } from "./state-store.mjs";

const SRC_DIR = path.dirname(fileURLToPath(import.meta.url));

export function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err && err.code === "EPERM";
  }
}

export function readPidFile() {
  const { pidFile } = getPaths();
  if (!fs.existsSync(pidFile)) return null;
  try {
    const raw = fs.readFileSync(pidFile, "utf8").trim();
    const pid = Number.parseInt(raw, 10);
    return Number.isInteger(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function getDaemonStatus() {
  const pid = readPidFile();
  const running = pid != null && isPidAlive(pid);
  return {
    running,
    pid: running ? pid : null,
    stalePid: !running && pid != null ? pid : null,
  };
}

function sleepSync(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

export function ensureWatcherDaemon() {
  ensureStateDir();
  const status = getDaemonStatus();
  if (status.running) {
    return { running: true, pid: status.pid, started: false };
  }

  const { logFile } = getPaths();
  const daemonScript = path.join(SRC_DIR, "watcher-daemon.mjs");
  const outFd = fs.openSync(logFile, "a");

  try {
    const child = spawn(process.execPath, [daemonScript], {
      detached: true,
      stdio: ["ignore", outFd, outFd],
      env: {
        ...process.env,
        CODEX_BIN: resolveCodexBin(),
      },
    });
    child.unref();

    const deadline = Date.now() + 400;
    while (Date.now() < deadline) {
      const current = getDaemonStatus();
      if (current.running) {
        return { running: true, pid: current.pid, started: true };
      }
      sleepSync(25);
    }

    return {
      running: isPidAlive(child.pid),
      pid: child.pid || null,
      started: true,
    };
  } finally {
    fs.closeSync(outFd);
  }
}

export function wakeWatcherDaemon() {
  const status = getDaemonStatus();
  if (!status.running || !status.pid) return false;
  try {
    process.kill(status.pid, "SIGUSR1");
    return true;
  } catch {
    return false;
  }
}

export function stopWatcherDaemon() {
  const { pidFile } = getPaths();
  const pid = readPidFile();
  if (!pid) {
    return { stopped: false, reason: "not_running" };
  }
  if (!isPidAlive(pid)) {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // ignore
    }
    return { stopped: false, reason: "stale_pid_cleaned", pid };
  }
  try {
    process.kill(pid, "SIGTERM");
  } catch {
    // ignore
  }
  const deadline = Date.now() + 1500;
  while (Date.now() < deadline && isPidAlive(pid)) {
    sleepSync(40);
  }
  if (isPidAlive(pid)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // ignore
    }
  }
  try {
    fs.unlinkSync(pidFile);
  } catch {
    // ignore
  }
  return { stopped: true, pid };
}
