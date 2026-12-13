import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export function resolveCodexHome() {
  return process.env.CODEX_HOME || path.join(os.homedir(), ".codex");
}

export function resolveStateDir() {
  return (
    process.env.LIMIT_CONTINUER_STATE_DIR ||
    path.join(resolveCodexHome(), "plugins", "data", "limit-continuer")
  );
}

export function resolveControlSocketPath() {
  return (
    process.env.LIMIT_CONTINUER_WS_UNIX_SOCK ||
    path.join(resolveCodexHome(), "app-server-control", "app-server-control.sock")
  );
}

export function getPaths() {
  const codexHome = resolveCodexHome();
  const stateDir = resolveStateDir();
  return {
    codexHome,
    stateDir,
    stateFile: path.join(stateDir, "state.json"),
    lockFile: path.join(stateDir, "state.lock"),
    pidFile: path.join(stateDir, "watcher.pid"),
    logFile: path.join(stateDir, "watcher.log"),
  };
}

function isExecutable(filePath) {
  if (!filePath) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

export function resolveCodexBin() {
  const candidates = [
    process.env.LIMIT_CONTINUER_CODEX_BIN,
    process.env.CODEX_BIN,
    path.join(path.dirname(process.execPath), "codex"),
    "/opt/homebrew/bin/codex",
    "/usr/local/bin/codex",
    path.join(os.homedir(), ".local", "bin", "codex"),
    "/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex",
  ];

  for (const candidate of candidates) {
    if (isExecutable(candidate)) return candidate;
  }

  const pathEntries = (process.env.PATH || "").split(path.delimiter).filter(Boolean);
  for (const dir of pathEntries) {
    const candidate = path.join(dir, "codex");
    if (isExecutable(candidate)) return candidate;
  }

  const nvmVersionsDir = path.join(process.env.NVM_DIR || path.join(os.homedir(), ".nvm"), "versions", "node");
  if (fs.existsSync(nvmVersionsDir)) {
    const versions = fs.readdirSync(nvmVersionsDir).sort().reverse();
    for (const ver of versions) {
      const candidate = path.join(nvmVersionsDir, ver, "bin", "codex");
      if (isExecutable(candidate)) return candidate;
    }
  }

  return "codex";
}
