import { updateState } from "./state-store.mjs";
import { ensureWatcherDaemon, wakeWatcherDaemon } from "./daemon-control.mjs";

const WAKE_EVENTS = new Set([
  "Stop",
  "stop",
  "PostModelRequest",
  "postModelRequest",
  "post_model_request",
  "Interrupt",
  "interrupt",
  "UserPromptSubmit",
  "userPromptSubmit",
  "user_prompt_submit",
]);

async function readStdin() {
  return new Promise((resolve) => {
    let data = "";
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", (chunk) => {
      data += chunk;
    });
    process.stdin.on("end", () => resolve(data));
    process.stdin.on("error", () => resolve(data));
    setTimeout(() => resolve(data), 1000);
  });
}

async function main() {
  try {
    const raw = (await readStdin()).trim();
    let payload = {};
    if (raw) {
      try {
        payload = JSON.parse(raw);
      } catch {
        payload = {};
      }
    }

    const sessionId = payload.session_id || payload.thread_id || null;
    const eventName = payload.hook_event_name || payload.event_name || "unknown";
    const nowSec = Math.floor(Date.now() / 1000);

    if (sessionId) {
      updateState((s) => {
        s.trackedThreads[sessionId] = {
          cwd: payload.cwd || s.trackedThreads[sessionId]?.cwd || null,
          lastSeenAtSec: nowSec,
          lastEvent: eventName,
        };
        // Keep trackedThreads bounded to the 100 most recent sessions
        const entries = Object.entries(s.trackedThreads);
        if (entries.length > 100) {
          entries.sort((a, b) => (b[1]?.lastSeenAtSec || 0) - (a[1]?.lastSeenAtSec || 0));
          s.trackedThreads = Object.fromEntries(entries.slice(0, 100));
        }
        return s;
      });
    }

    ensureWatcherDaemon();
    if (WAKE_EVENTS.has(eventName)) {
      wakeWatcherDaemon();
    }
  } catch {
    // Never fail closed or disrupt Codex turns
  }

  process.stdout.write("{}\n");
}

main();
