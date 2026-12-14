import { spawn } from "node:child_process";

export const NOTIFICATION_APPLESCRIPT = [
  "on run argv",
  "  set ttl to item 1 of argv",
  "  set sub to item 2 of argv",
  "  set msg to item 3 of argv",
  "  display notification msg with title ttl subtitle sub",
  "end run",
].join("\n");

export function buildOsascriptArgs({
  title = "Codex Limit Continuer",
  subtitle = "",
  message = "",
  script = NOTIFICATION_APPLESCRIPT,
} = {}) {
  return [
    "-e",
    script,
    "--",
    String(title || "Codex Limit Continuer"),
    String(subtitle || ""),
    String(message || ""),
  ];
}

export function sendNotification({
  title = "Codex Limit Continuer",
  subtitle = "",
  message = "",
  enabled = true,
}) {
  if (!enabled) return false;
  if (process.platform !== "darwin") return false;
  if (process.env.LIMIT_CONTINUER_DISABLE_OSASCRIPT === "1") return false;

  try {
    const child = spawn(
      "/usr/bin/osascript",
      buildOsascriptArgs({ title, subtitle, message }),
      {
        detached: true,
        stdio: "ignore",
        env: {
          ...process.env,
          LANG: process.env.LANG || "en_US.UTF-8",
          LC_CTYPE: process.env.LC_CTYPE || "UTF-8",
        },
      }
    );
    child.unref();
    return true;
  } catch {
    return false;
  }
}
