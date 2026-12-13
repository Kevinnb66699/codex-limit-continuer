import { normalizeConfig, sortQueueEntries } from "./core.mjs";
import { loadState, updateState } from "./state-store.mjs";
import { ensureWatcherDaemon, getDaemonStatus, wakeWatcherDaemon } from "./daemon-control.mjs";

const SERVER_INFO = {
  name: "limit-continuer",
  version: "0.1.0",
};

const TOOLS = [
  {
    name: "limit_continuer_status",
    description:
      "Inspect the Codex Limit Continuer background daemon status, latest rate-limit check, pending auto-resume queue (/goal and chat threads), and recent history.",
    inputSchema: {
      type: "object",
      properties: {},
      additionalProperties: false,
    },
  },
  {
    name: "limit_continuer_configure",
    description:
      "Update configuration for Codex Limit Continuer (continuation prompts, cooldown buffer, retry limits, notifications, or pause/resume auto-continuation).",
    inputSchema: {
      type: "object",
      properties: {
        continuePrompt: { type: "string", description: "Prompt sent to resume a mid-turn interrupted normal chat." },
        goalContinuePrompt: { type: "string", description: "Prompt sent when reactivating a usageLimited /goal thread." },
        cooldownBufferSec: { type: "integer", minimum: 0, description: "Extra seconds to wait after quota reset before resuming." },
        maxConsecutiveRetries: { type: "integer", minimum: 1, description: "Maximum consecutive retries if resumption fails despite allowed quota." },
        notificationsEnabled: { type: "boolean", description: "Whether to display macOS desktop notifications on auto-resume." },
        paused: { type: "boolean", description: "Set true to pause automatic resumption without stopping monitoring." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "limit_continuer_manage_queue",
    description:
      "Manage the pending auto-resume queue: wake the daemon for an immediate check, remove one threadId from the queue, or clear all pending entries.",
    inputSchema: {
      type: "object",
      required: ["action"],
      properties: {
        action: { type: "string", enum: ["wake", "remove", "clear"] },
        threadId: { type: "string", description: "Required when action is 'remove'." },
      },
      additionalProperties: false,
    },
  },
];

// Ensure the detached watcher daemon starts as soon as Codex loads this MCP server
try {
  ensureWatcherDaemon();
} catch {
  // Ignore startup failure; tools will surface status
}

let framingMode = null; // "jsonl" | "content-length"
let buffer = Buffer.alloc(0);

function sendMessage(msg) {
  const json = JSON.stringify(msg);
  if (framingMode === "content-length") {
    const body = Buffer.from(json, "utf8");
    process.stdout.write(`Content-Length: ${body.length}\r\n\r\n`);
    process.stdout.write(body);
  } else {
    process.stdout.write(json + "\n");
  }
}

function makeToolResult(data, isError = false) {
  return {
    content: [
      {
        type: "text",
        text: JSON.stringify(data, null, 2),
      },
    ],
    isError,
  };
}

function handleToolCall(name, args = {}) {
  if (name === "limit_continuer_status") {
    const daemon = getDaemonStatus();
    const state = loadState();
    return makeToolResult({
      daemon,
      activatedAtSec: state.activatedAtSec,
      baselineInitialized: state.baselineInitialized,
      lastRateLimitCheck: state.lastRateLimitCheck,
      config: state.config,
      pendingQueue: sortQueueEntries(Object.values(state.pendingQueue)),
      recentHistory: state.history.slice(-10),
    });
  }

  if (name === "limit_continuer_configure") {
    const nextState = updateState((s) => {
      s.config = normalizeConfig({ ...s.config, ...args });
      return s;
    });
    ensureWatcherDaemon();
    wakeWatcherDaemon();
    return makeToolResult({
      updated: true,
      config: nextState.config,
    });
  }

  if (name === "limit_continuer_manage_queue") {
    const action = args.action;
    if (action === "wake") {
      const daemon = ensureWatcherDaemon();
      const signaled = wakeWatcherDaemon();
      return makeToolResult({ action: "wake", daemon, signaled });
    }
    if (action === "remove") {
      if (!args.threadId) {
        return makeToolResult({ error: "threadId is required for action 'remove'" }, true);
      }
      let removed = false;
      updateState((s) => {
        if (s.pendingQueue[args.threadId]) {
          delete s.pendingQueue[args.threadId];
          removed = true;
        }
        return s;
      });
      return makeToolResult({ action: "remove", threadId: args.threadId, removed });
    }
    if (action === "clear") {
      let clearedCount = 0;
      updateState((s) => {
        clearedCount = Object.keys(s.pendingQueue).length;
        s.pendingQueue = {};
        return s;
      });
      return makeToolResult({ action: "clear", clearedCount });
    }
    return makeToolResult({ error: `Unknown action: ${action}` }, true);
  }

  return makeToolResult({ error: `Unknown tool: ${name}` }, true);
}

function handleMessage(msg) {
  if (!msg || typeof msg !== "object") return;
  const { id, method, params } = msg;

  // Notifications without id do not receive responses
  if (id === undefined || id === null) {
    return;
  }

  if (method === "initialize") {
    sendMessage({
      jsonrpc: "2.0",
      id,
      result: {
        protocolVersion: params?.protocolVersion || "2024-11-05",
        capabilities: {
          tools: {},
        },
        serverInfo: SERVER_INFO,
      },
    });
    return;
  }

  if (method === "ping") {
    sendMessage({ jsonrpc: "2.0", id, result: {} });
    return;
  }

  if (method === "tools/list") {
    sendMessage({
      jsonrpc: "2.0",
      id,
      result: { tools: TOOLS },
    });
    return;
  }

  if (method === "tools/call") {
    const result = handleToolCall(params?.name, params?.arguments || {});
    sendMessage({
      jsonrpc: "2.0",
      id,
      result,
    });
    return;
  }

  sendMessage({
    jsonrpc: "2.0",
    id,
    error: {
      code: -32601,
      message: `Method not found: ${method}`,
    },
  });
}

function drainBuffer() {
  while (buffer.length > 0) {
    if (!framingMode) {
      const preview = buffer.slice(0, 64).toString("utf8");
      if (/^\s*Content-Length:/i.test(preview)) {
        framingMode = "content-length";
      } else if (buffer.includes(0x0a)) {
        framingMode = "jsonl";
      } else {
        return;
      }
    }

    if (framingMode === "content-length") {
      const headerEnd = buffer.indexOf("\r\n\r\n");
      if (headerEnd === -1) return;
      const headerStr = buffer.slice(0, headerEnd).toString("utf8");
      const match = /Content-Length:\s*(\d+)/i.exec(headerStr);
      if (!match) {
        buffer = buffer.slice(headerEnd + 4);
        continue;
      }
      const len = Number.parseInt(match[1], 10);
      const total = headerEnd + 4 + len;
      if (buffer.length < total) return;
      const bodyStr = buffer.slice(headerEnd + 4, total).toString("utf8");
      buffer = buffer.slice(total);
      try {
        handleMessage(JSON.parse(bodyStr));
      } catch {
        // ignore malformed frame
      }
    } else {
      const nl = buffer.indexOf("\n");
      if (nl === -1) return;
      const line = buffer.slice(0, nl).toString("utf8").trim();
      buffer = buffer.slice(nl + 1);
      if (!line) continue;
      try {
        handleMessage(JSON.parse(line));
      } catch {
        // ignore malformed line
      }
    }
  }
}

process.stdin.on("data", (chunk) => {
  buffer = Buffer.concat([buffer, chunk]);
  drainBuffer();
});
