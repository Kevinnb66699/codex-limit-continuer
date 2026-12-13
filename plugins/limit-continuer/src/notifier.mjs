import { spawn } from "node:child_process";

const APPLESCRIPT = [
  'set msg to system attribute "NOTIFY_MSG"',
  'set ttl to system attribute "NOTIFY_TITLE"',
  'set sub to system attribute "NOTIFY_SUBTITLE"',
  'display notification msg with title ttl subtitle sub',
].join("\n");

export function sendNotification({ title = "Codex Limit Continuer", subtitle = "", message = "", enabled = true }) {
  if (!enabled) return false;
  if (process.platform !== "darwin") return false;
  if (process.env.LIMIT_CONTINUER_DISABLE_OSASCRIPT === "1") return false;

  try {
    const child = spawn("/usr/bin/osascript", ["-e", APPLESCRIPT], {
      detached: true,
      stdio: "ignore",
      env: {
        ...process.env,
        NOTIFY_TITLE: String(title || "Codex Limit Continuer"),
        NOTIFY_SUBTITLE: String(subtitle || ""),
        NOTIFY_MSG: String(message || ""),
      },
    });
    child.unref();
    return true;
  } catch {
    return false;
  }
}
