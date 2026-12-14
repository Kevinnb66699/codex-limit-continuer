import test from "node:test";
import assert from "node:assert/strict";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { Duplex, PassThrough } from "node:stream";
import { spawn, spawnSync } from "node:child_process";
import readline from "node:readline";
import { fileURLToPath } from "node:url";

import {
  DEFAULT_CONFIG,
  buildResumePlan,
  evaluateRateLimitRecovery,
  hasTurnMadeProgress,
  isActiveWriterError,
  isQuotaOrRateLimitError,
  sortQueueEntries,
} from "../plugins/limit-continuer/src/core.mjs";
import { AppServerClient } from "../plugins/limit-continuer/src/app-server-client.mjs";
import { buildOsascriptArgs } from "../plugins/limit-continuer/src/notifier.mjs";
import { resolveCodexBin } from "../plugins/limit-continuer/src/paths.mjs";

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const PLUGIN_SRC = path.join(REPO_ROOT, "plugins", "limit-continuer", "src");

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function waitForCondition(fn, timeoutMs = 15000, intervalMs = 50) {
  return new Promise((resolve, reject) => {
    const deadline = Date.now() + timeoutMs;
    const check = () => {
      try {
        const val = fn();
        if (val) {
          resolve(val);
          return;
        }
      } catch (err) {
        reject(err);
        return;
      }
      if (Date.now() >= deadline) {
        reject(new Error(`Condition timed out after ${timeoutMs}ms`));
        return;
      }
      setTimeout(check, intervalMs);
    };
    check();
  });
}

test("isQuotaOrRateLimitError matches quota/rate limits and rejects non-recoverable errors", () => {
  assert.equal(isQuotaOrRateLimitError({ codexErrorInfo: "usageLimitExceeded", message: "limit" }), true);
  assert.equal(isQuotaOrRateLimitError({ codexErrorInfo: "rateLimitExceeded", message: "429" }), true);
  assert.equal(
    isQuotaOrRateLimitError({ codexErrorInfo: { httpConnectionFailed: { httpStatusCode: 429 } }, message: "" }),
    true
  );
  assert.equal(
    isQuotaOrRateLimitError({ codexErrorInfo: "other", message: "You hit your usage limit. Try again at 5:00 PM." }),
    true
  );

  assert.equal(isQuotaOrRateLimitError({ codexErrorInfo: "contextWindowExceeded", message: "usage limit" }), false);
  assert.equal(isQuotaOrRateLimitError({ codexErrorInfo: "sessionBudgetExceeded", message: "budget" }), false);
  assert.equal(isQuotaOrRateLimitError({ codexErrorInfo: "unauthorized", message: "401" }), false);
  assert.equal(isQuotaOrRateLimitError({ codexErrorInfo: "badRequest", message: "invalid" }), false);
  assert.equal(isQuotaOrRateLimitError({ codexErrorInfo: "sandboxError", message: "blocked" }), false);
  assert.equal(isQuotaOrRateLimitError(null), false);
});

test("buildResumePlan selects goal resume, zero-progress original retry, or mid-turn continue", () => {
  // 1. /goal usageLimited
  const goalPlan = buildResumePlan({
    goal: { status: "usageLimited", objective: "Ship feature X" },
    failedTurn: null,
    config: DEFAULT_CONFIG,
  });
  assert.equal(goalPlan.mode, "goal");
  assert.equal(goalPlan.strategy, "resume_goal");
  assert.equal(goalPlan.objective, "Ship feature X");
  assert.equal(goalPlan.input[0].text, DEFAULT_CONFIG.goalContinuePrompt);

  // 2. Normal chat failed before any progress -> retry exact original UserInput[]
  const originalInput = [{ type: "text", text: "帮我重构 auth 模块", text_elements: [] }];
  const zeroProgressTurn = {
    id: "turn-1",
    status: "failed",
    items: [
      { type: "userMessage", id: "u1", clientId: null, content: originalInput },
      { type: "reasoning", id: "r1", summary: [], content: [] },
    ],
  };
  assert.equal(hasTurnMadeProgress(zeroProgressTurn), false);
  const retryPlan = buildResumePlan({ goal: null, failedTurn: zeroProgressTurn, config: DEFAULT_CONFIG });
  assert.equal(retryPlan.mode, "chat");
  assert.equal(retryPlan.strategy, "retry_original");
  assert.deepEqual(retryPlan.input, originalInput);

  // 3. Normal chat failed mid-turn after tool execution -> continue prompt
  const midTurn = {
    id: "turn-2",
    status: "failed",
    items: [
      { type: "userMessage", id: "u2", clientId: null, content: originalInput },
      { type: "commandExecution", id: "c1", command: "npm test" },
    ],
  };
  assert.equal(hasTurnMadeProgress(midTurn), true);
  const continuePlan = buildResumePlan({ goal: null, failedTurn: midTurn, config: DEFAULT_CONFIG });
  assert.equal(continuePlan.mode, "chat");
  assert.equal(continuePlan.strategy, "continue_prompt");
  assert.equal(continuePlan.input[0].text, DEFAULT_CONFIG.continuePrompt);
});

test("evaluateRateLimitRecovery handles exhausted, cooldown, recovered, and null fallback", () => {
  const now = 1000;
  const cfg = { ...DEFAULT_CONFIG, cooldownBufferSec: 15, pollIntervalSec: 30 };

  const exhausted = evaluateRateLimitRecovery(
    {
      ordinaryUsageAllowed: false,
      rateLimits: {
        primary: { usedPercent: 100, resetsAt: 1020 },
        secondary: null,
        spendControlReached: false,
        rateLimitReachedType: "rate_limit_reached",
      },
    },
    now,
    0,
    cfg
  );
  assert.equal(exhausted.recovered, false);
  assert.equal(exhausted.reason, "quota_exhausted");
  assert.equal(exhausted.resetsAtSec, 1020);

  const cooling = evaluateRateLimitRecovery({ ordinaryUsageAllowed: true, rateLimits: {} }, now, 1010, cfg);
  assert.equal(cooling.recovered, false);
  assert.equal(cooling.reason, "cooldown_buffer");
  assert.equal(cooling.nextCheckAtSec, 1010);

  const ready = evaluateRateLimitRecovery({ ordinaryUsageAllowed: true, rateLimits: {} }, now, 990, cfg);
  assert.equal(ready.recovered, true);
  assert.equal(ready.reason, "ordinary_usage_allowed");

  const fallbackWaiting = evaluateRateLimitRecovery({ ordinaryUsageAllowed: null, rateLimits: {} }, now, 1050, cfg);
  assert.equal(fallbackWaiting.recovered, false);
  assert.equal(fallbackWaiting.reason, "fallback_wait");

  const fallbackReady = evaluateRateLimitRecovery({ ordinaryUsageAllowed: null, rateLimits: {} }, 1060, 1050, cfg);
  assert.equal(fallbackReady.recovered, true);
  assert.equal(fallbackReady.reason, "fallback_backoff_elapsed");

  // Network/RPC failure (null response) must NEVER be treated as recovered
  const offline = evaluateRateLimitRecovery(null, now, 1090, cfg);
  assert.equal(offline.recovered, false);
  assert.equal(offline.reason, "rate_limit_check_failed");
  assert.equal(offline.resetsAtSec, 1090);

  assert.equal(isActiveWriterError(new Error("thread abc already has an active writer")), true);
  assert.equal(isActiveWriterError(new Error("thread abc already has a live local writer")), true);
  assert.equal(isActiveWriterError(new Error("some other error")), false);
});

test("sortQueueEntries prioritizes /goal threads then most recently updated", () => {
  const sorted = sortQueueEntries([
    { threadId: "chat-old", mode: "chat", threadUpdatedAtSec: 100 },
    { threadId: "goal-old", mode: "goal", threadUpdatedAtSec: 50 },
    { threadId: "chat-new", mode: "chat", threadUpdatedAtSec: 200 },
    { threadId: "goal-new", mode: "goal", threadUpdatedAtSec: 150 },
  ]);
  assert.deepEqual(
    sorted.map((x) => x.threadId),
    ["goal-new", "goal-old", "chat-new", "chat-old"]
  );
});

test("E2E watcher-daemon ignores baseline failures and serially resumes goal -> newer zero-progress chat -> older mid-turn chat", async () => {
  const tmpDir = makeTmpDir("limit-continuer-e2e-");
  const mockServerScript = path.join(tmpDir, "mock-app-server.mjs");
  const controlFile = path.join(tmpDir, "control.json");
  const eventsFile = path.join(tmpDir, "rpc-log.jsonl");

  const startSec = Math.floor(Date.now() / 1000);

  // Initial state with 2 pre-existing failed threads (must be ignored by baseline!)
  const initialControl = {
    ordinaryUsageAllowed: false,
    resetsAt: startSec + 3600,
    threads: {
      "pre-chat": {
        id: "pre-chat",
        name: "Old Failed Chat",
        cwd: tmpDir,
        updatedAt: startSec - 600,
        status: { type: "idle" },
        parentThreadId: null,
        ephemeral: false,
        goal: null,
        turns: [
          {
            id: "turn-pre-chat",
            status: "failed",
            completedAt: startSec - 600,
            error: { codexErrorInfo: "usageLimitExceeded", message: "Old quota limit" },
            items: [{ type: "userMessage", id: "u0", clientId: null, content: [{ type: "text", text: "old", text_elements: [] }] }],
          },
        ],
      },
      "pre-goal": {
        id: "pre-goal",
        name: "Old Limited Goal",
        cwd: tmpDir,
        updatedAt: startSec - 500,
        status: { type: "idle" },
        parentThreadId: null,
        ephemeral: false,
        goal: {
          threadId: "pre-goal",
          objective: "Old objective",
          status: "usageLimited",
          tokenBudget: null,
          tokensUsed: 100,
          timeUsedSeconds: 10,
          createdAt: startSec - 700,
          updatedAt: startSec - 500,
        },
        turns: [],
      },
    },
  };
  fs.writeFileSync(controlFile, JSON.stringify(initialControl, null, 2));

  // Mock JSONL app-server script
  const mockCode = `
import fs from "node:fs";
import readline from "node:readline";

const controlPath = process.env.MOCK_CONTROL_FILE;
const logPath = process.env.MOCK_EVENTS_FILE;

function readControl() {
  return JSON.parse(fs.readFileSync(controlPath, "utf8"));
}
function writeControl(data) {
  fs.writeFileSync(controlPath, JSON.stringify(data, null, 2));
}
function logRpc(entry) {
  fs.appendFileSync(logPath, JSON.stringify({ ...entry, ts: Date.now() }) + "\\n");
}
function send(obj) {
  process.stdout.write(JSON.stringify(obj) + "\\n");
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id === undefined || msg.id === null) return;

  const { id, method, params = {} } = msg;
  const ctrl = readControl();

  if (method === "initialize") {
    send({ id, result: { userAgent: "mock/0.174.0", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" } });
    return;
  }
  if (method === "thread/list") {
    const data = Object.values(ctrl.threads).map(({ goal, turns, ...t }) => ({ ...t, turns: [] }));
    send({ id, result: { data, nextCursor: null } });
    return;
  }
  if (method === "thread/loaded/list") {
    send({ id, result: { data: Object.keys(ctrl.threads), nextCursor: null } });
    return;
  }
  if (method === "thread/read") {
    const t = ctrl.threads[params.threadId];
    if (!t) {
      send({ id, error: { code: -32000, message: "thread not found" } });
      return;
    }
    const { goal, turns, ...meta } = t;
    send({ id, result: { thread: { ...meta, turns: params.includeTurns ? turns : [] } } });
    return;
  }
  if (method === "thread/goal/get") {
    const t = ctrl.threads[params.threadId];
    send({ id, result: { goal: t?.goal || null } });
    return;
  }
  if (method === "thread/turns/list") {
    const t = ctrl.threads[params.threadId];
    const turns = t?.turns ? [...t.turns].reverse().slice(0, params.limit || 10) : [];
    send({ id, result: { data: turns, nextCursor: null, backwardsCursor: null } });
    return;
  }
  if (method === "account/rateLimits/read") {
    send({
      id,
      result: {
        ordinaryUsageAllowed: ctrl.ordinaryUsageAllowed,
        rateLimits: {
          primary: { usedPercent: ctrl.ordinaryUsageAllowed ? 10 : 100, resetsAt: ctrl.ordinaryUsageAllowed ? null : ctrl.resetsAt },
          secondary: null,
          spendControlReached: false,
          rateLimitReachedType: ctrl.ordinaryUsageAllowed ? null : "rate_limit_reached",
        },
        rateLimitsByLimitId: null,
      },
    });
    return;
  }
  if (method === "thread/resume") {
    logRpc({ method, params });
    send({ id, result: { thread: { id: params.threadId } } });
    return;
  }
  if (method === "thread/goal/set") {
    logRpc({ method, params });
    const t = ctrl.threads[params.threadId];
    if (t && t.goal) {
      t.goal.status = params.status;
      writeControl(ctrl);
    }
    // Intentionally keep thread idle (matching real Codex 0.174.0) so daemon must call turn/start
    send({ id, result: { goal: t?.goal || null } });
    return;
  }
  if (method === "turn/start") {
    logRpc({ method, params });
    const t = ctrl.threads[params.threadId];
    const newTurn = {
      id: "turn-resumed-" + Date.now() + "-" + Math.random().toString(16).slice(2, 6),
      status: "completed",
      completedAt: Math.floor(Date.now() / 1000),
      error: null,
      items: [{ type: "agentMessage", id: "a1", text: "Resumed ok" }],
    };
    if (t) {
      t.status = { type: "active", activeFlags: [] };
      writeControl(ctrl);
    }
    send({ id, result: { turn: { ...newTurn, status: "inProgress" } } });
    // Complete turn asynchronously after 120ms to test serial ordering
    setTimeout(() => {
      const fresh = readControl();
      const ft = fresh.threads[params.threadId];
      if (ft) {
        ft.status = { type: "idle" };
        ft.turns.push(newTurn);
        writeControl(fresh);
      }
      logRpc({ event: "turn/completed", threadId: params.threadId });
      send({ method: "turn/completed", params: { threadId: params.threadId, turn: newTurn } });
    }, 120);
    return;
  }

  send({ id, error: { code: -32601, message: "unknown method " + method } });
});
`;
  fs.writeFileSync(mockServerScript, mockCode);

  const daemonEnv = {
    ...process.env,
    CODEX_HOME: tmpDir,
    LIMIT_CONTINUER_STATE_DIR: path.join(tmpDir, "state"),
    LIMIT_CONTINUER_APP_SERVER_CMD: process.execPath,
    LIMIT_CONTINUER_APP_SERVER_ARGS: JSON.stringify([mockServerScript]),
    LIMIT_CONTINUER_DISABLE_OSASCRIPT: "1",
    LIMIT_CONTINUER_GOAL_SETTLE_MS: "80",
    LIMIT_CONTINUER_TURN_POLL_MS: "100",
    MOCK_CONTROL_FILE: controlFile,
    MOCK_EVENTS_FILE: eventsFile,
  };

  // Pre-configure short poll & 0s cooldown for fast deterministic E2E test
  fs.mkdirSync(path.join(tmpDir, "state"), { recursive: true });
  fs.writeFileSync(
    path.join(tmpDir, "state", "state.json"),
    JSON.stringify({
      version: 1,
      activatedAtSec: startSec,
      baselineInitialized: false,
      ignoredTurnIds: [],
      ignoredGoalMarkers: {},
      trackedThreads: {},
      pendingQueue: {},
      history: [],
      lastRateLimitCheck: null,
      config: {
        ...DEFAULT_CONFIG,
        cooldownBufferSec: 0,
        pollIntervalSec: 1,
        sweepIntervalSec: 1,
      },
    })
  );

  const daemonProc = spawn(process.execPath, [path.join(PLUGIN_SRC, "watcher-daemon.mjs")], {
    env: daemonEnv,
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stateFile = path.join(tmpDir, "state", "state.json");

  try {
    // Wait for baseline initialization
    await waitForCondition(() => {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return s.baselineInitialized === true;
    });

    // Verify pre-existing threads are in baseline and NOT queued
    const afterBaseline = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(Object.keys(afterBaseline.pendingQueue).length, 0);
    assert.ok(afterBaseline.ignoredTurnIds.includes("turn-pre-chat"));
    assert.equal(afterBaseline.ignoredGoalMarkers["pre-goal"], startSec - 500);

    // Inject 3 new quota-limited threads AFTER activation while ordinaryUsageAllowed === false
    const now = Math.floor(Date.now() / 1000) + 1;
    const ctrl = JSON.parse(fs.readFileSync(controlFile, "utf8"));
    ctrl.threads["chat-a"] = {
      id: "chat-a",
      name: "Chat A (older mid-turn)",
      cwd: tmpDir,
      updatedAt: now + 10,
      status: { type: "idle" },
      parentThreadId: null,
      ephemeral: false,
      goal: null,
      turns: [
        {
          id: "turn-chat-a",
          status: "failed",
          completedAt: now + 10,
          error: { codexErrorInfo: "usageLimitExceeded", message: "Usage limit reached" },
          items: [
            { type: "userMessage", id: "ua", clientId: null, content: [{ type: "text", text: "修复构建", text_elements: [] }] },
            { type: "commandExecution", id: "ca", command: "npm run build" },
          ],
        },
      ],
    };
    ctrl.threads["chat-b"] = {
      id: "chat-b",
      name: "Chat B (newer zero-progress)",
      cwd: tmpDir,
      updatedAt: now + 20,
      status: { type: "idle" },
      parentThreadId: null,
      ephemeral: false,
      goal: null,
      turns: [
        {
          id: "turn-chat-b",
          status: "failed",
          completedAt: now + 20,
          error: { codexErrorInfo: "rateLimitExceeded", message: "Rate limit reached" },
          items: [
            { type: "userMessage", id: "ub", clientId: null, content: [{ type: "text", text: "帮我重构 auth 模块", text_elements: [] }] },
          ],
        },
      ],
    };
    ctrl.threads["goal-g"] = {
      id: "goal-g",
      name: "Goal G",
      cwd: tmpDir,
      updatedAt: now + 5,
      status: { type: "idle" },
      parentThreadId: null,
      ephemeral: false,
      goal: {
        threadId: "goal-g",
        objective: "Finish all migrations",
        status: "usageLimited",
        tokenBudget: null,
        tokensUsed: 500,
        timeUsedSeconds: 45,
        createdAt: now,
        updatedAt: now + 5,
      },
      turns: [],
    };
    fs.writeFileSync(controlFile, JSON.stringify(ctrl, null, 2));
    daemonProc.kill("SIGUSR1");

    // Wait for all 3 new threads to be queued
    await waitForCondition(() => {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return Object.keys(s.pendingQueue).length === 3;
    });

    // While quota is still exhausted, zero resume RPCs should have been fired
    assert.equal(fs.existsSync(eventsFile), false);

    // Flip quota to recovered!
    const ctrlRecovered = JSON.parse(fs.readFileSync(controlFile, "utf8"));
    ctrlRecovered.ordinaryUsageAllowed = true;
    fs.writeFileSync(controlFile, JSON.stringify(ctrlRecovered, null, 2));
    daemonProc.kill("SIGUSR1");

    // Wait until all 3 queued threads are resumed and dequeued
    await waitForCondition(() => {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return Object.keys(s.pendingQueue).length === 0 && s.history.length === 3;
    }, 15000);

    const logLines = fs
      .readFileSync(eventsFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    // Confirm pre-existing threads were NEVER touched
    for (const entry of logLines) {
      const tid = entry.params?.threadId || entry.threadId;
      assert.notEqual(tid, "pre-chat");
      assert.notEqual(tid, "pre-goal");
    }

    // Verify exact serial order: goal-g -> (completed) -> chat-b -> (completed) -> chat-a -> (completed)
    const turnStarts = logLines.filter((e) => e.method === "turn/start");
    assert.deepEqual(
      turnStarts.map((e) => e.params.threadId),
      ["goal-g", "chat-b", "chat-a"]
    );

    // Verify Goal G had thread/goal/set(status=active, origin=user) BEFORE turn/start
    const goalSetIdx = logLines.findIndex(
      (e) => e.method === "thread/goal/set" && e.params.threadId === "goal-g"
    );
    const goalTurnIdx = logLines.findIndex(
      (e) => e.method === "turn/start" && e.params.threadId === "goal-g"
    );
    const goalDoneIdx = logLines.findIndex(
      (e) => e.event === "turn/completed" && e.threadId === "goal-g"
    );
    const chatBStartIdx = logLines.findIndex(
      (e) => e.method === "turn/start" && e.params.threadId === "chat-b"
    );
    const chatBDoneIdx = logLines.findIndex(
      (e) => e.event === "turn/completed" && e.threadId === "chat-b"
    );
    const chatAStartIdx = logLines.findIndex(
      (e) => e.method === "turn/start" && e.params.threadId === "chat-a"
    );

    assert.ok(goalSetIdx !== -1 && goalSetIdx < goalTurnIdx);
    assert.equal(logLines[goalSetIdx].params.status, "active");
    assert.equal(logLines[goalSetIdx].params.origin, "user");
    assert.ok(goalDoneIdx < chatBStartIdx, "Goal G must finish before Chat B starts (serial)");
    assert.ok(chatBDoneIdx < chatAStartIdx, "Chat B must finish before Chat A starts (serial)");

    // Verify Chat B re-sent exact original input, Chat A sent continuation prompt
    assert.equal(turnStarts[1].params.input[0].text, "帮我重构 auth 模块");
    assert.equal(turnStarts[2].params.input[0].text, DEFAULT_CONFIG.continuePrompt);
  } finally {
    daemonProc.kill("SIGTERM");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("MCP server supports JSONL framing, tools/list, status, configure, and queue management", async () => {
  const tmpDir = makeTmpDir("limit-continuer-mcp-");
  const env = {
    ...process.env,
    CODEX_HOME: tmpDir,
    LIMIT_CONTINUER_STATE_DIR: path.join(tmpDir, "state"),
    // Point app-server at a harmless sleeper so daemon spawned by MCP server stays clean
    LIMIT_CONTINUER_APP_SERVER_CMD: process.execPath,
    LIMIT_CONTINUER_APP_SERVER_ARGS: JSON.stringify(["-e", "setInterval(() => {}, 10000)"]),
    LIMIT_CONTINUER_DISABLE_OSASCRIPT: "1",
  };

  const proc = spawn(process.execPath, [path.join(PLUGIN_SRC, "mcp-server.mjs")], {
    env,
    stdio: ["pipe", "pipe", "pipe"],
  });

  const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
  const pending = new Map();
  rl.on("line", (line) => {
    const msg = JSON.parse(line);
    if (pending.has(msg.id)) {
      pending.get(msg.id)(msg);
      pending.delete(msg.id);
    }
  });

  const rpc = (id, method, params) =>
    new Promise((resolve) => {
      pending.set(id, resolve);
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
    });

  try {
    const init = await rpc(1, "initialize", { protocolVersion: "2024-11-05", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    assert.equal(init.result.serverInfo.name, "limit-continuer");

    const list = await rpc(2, "tools/list", {});
    const toolNames = list.result.tools.map((t) => t.name);
    assert.deepEqual(toolNames, [
      "limit_continuer_status",
      "limit_continuer_configure",
      "limit_continuer_manage_queue",
    ]);

    const cfgRes = await rpc(3, "tools/call", {
      name: "limit_continuer_configure",
      arguments: { cooldownBufferSec: 25, paused: true },
    });
    const cfgBody = JSON.parse(cfgRes.result.content[0].text);
    assert.equal(cfgBody.config.cooldownBufferSec, 25);
    assert.equal(cfgBody.config.paused, true);

    const statusRes = await rpc(4, "tools/call", {
      name: "limit_continuer_status",
      arguments: {},
    });
    const statusBody = JSON.parse(statusRes.result.content[0].text);
    assert.equal(statusBody.config.cooldownBufferSec, 25);
    assert.equal(statusBody.config.paused, true);
  } finally {
    proc.kill("SIGTERM");
    // Stop daemon spawned inside tmpDir
    const pidPath = path.join(tmpDir, "state", "watcher.pid");
    if (fs.existsSync(pidPath)) {
      const pid = Number.parseInt(fs.readFileSync(pidPath, "utf8").trim(), 10);
      if (Number.isInteger(pid)) {
        try {
          process.kill(pid, "SIGTERM");
        } catch {
          // ignore
        }
      }
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("Real codex-cli packages and loads local marketplace, plugin, hooks (0 warnings/errors), skill, and MCP", async () => {
  const codexBin = resolveCodexBin();
  const tmpCodexHome = makeTmpDir("limit-continuer-codex-pkg-");
  const env = { ...process.env, CODEX_HOME: tmpCodexHome };

  try {
    const rAddMp = spawnSync(codexBin, ["plugin", "marketplace", "add", REPO_ROOT, "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(rAddMp.status, 0, `marketplace add failed: ${rAddMp.stderr}`);
    const mpJson = JSON.parse(rAddMp.stdout);
    assert.equal(mpJson.marketplaceName, "limit-continuer");

    const rAddPlug = spawnSync(codexBin, ["plugin", "add", "limit-continuer@limit-continuer", "--json"], {
      env,
      encoding: "utf8",
    });
    assert.equal(rAddPlug.status, 0, `plugin add failed: ${rAddPlug.stderr}`);
    const plugJson = JSON.parse(rAddPlug.stdout);
    assert.equal(plugJson.pluginId, "limit-continuer@limit-continuer");

    // Verify plugin/read & hooks/list via real codex app-server
    const proc = spawn(codexBin, ["app-server"], { env, stdio: ["pipe", "pipe", "pipe"] });
    const rl = readline.createInterface({ input: proc.stdout, crlfDelay: Infinity });
    const pending = new Map();
    rl.on("line", (line) => {
      const trimmed = line.trim();
      if (!trimmed) return;
      const obj = JSON.parse(trimmed);
      if (obj.id != null && pending.has(obj.id)) {
        pending.get(obj.id)(obj);
        pending.delete(obj.id);
      }
    });
    const rpc = (id, method, params) =>
      new Promise((resolve) => {
        pending.set(id, resolve);
        proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n");
      });

    try {
      await rpc(1, "initialize", {
        clientInfo: { name: "pkg-test", version: "0.1.0" },
        capabilities: { experimentalApi: true, requestAttestation: false },
      });
      proc.stdin.write(JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n");

      const detail = await rpc(2, "plugin/read", {
        marketplacePath: path.join(REPO_ROOT, ".agents", "plugins", "marketplace.json"),
        pluginName: "limit-continuer",
      });
      assert.equal(detail.result.plugin.summary.installed, true);
      assert.equal(detail.result.plugin.summary.enabled, true);
      assert.deepEqual(detail.result.plugin.mcpServers, ["limit-continuer"]);
      assert.equal(detail.result.plugin.skills.length, 1);
      assert.equal(detail.result.plugin.hooks.length, 5);

      const hooksList = await rpc(3, "hooks/list", { cwds: [tmpCodexHome] });
      const entry = hooksList.result.data[0];
      assert.deepEqual(entry.warnings, []);
      assert.deepEqual(entry.errors, []);
      assert.equal(entry.hooks.length, 5);
    } finally {
      proc.kill("SIGTERM");
    }
  } finally {
    fs.rmSync(tmpCodexHome, { recursive: true, force: true });
  }
});

test("AppServerClient RFC 6455 WebSocket transport handles upgrade, masked requests, fragmented text, and ping/pong", async () => {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();

  const clientSide = new Duplex({
    read() {},
    write(chunk, enc, cb) {
      clientToServer.write(chunk, enc, cb);
    },
  });
  serverToClient.on("data", (chunk) => clientSide.push(chunk));
  serverToClient.on("end", () => clientSide.push(null));

  function makeServerFrame(opcode, payload, fin = true) {
    const buf = Buffer.isBuffer(payload) ? payload : Buffer.from(String(payload), "utf8");
    const first = (fin ? 0x80 : 0x00) | opcode;
    let header;
    if (buf.length < 126) {
      header = Buffer.from([first, buf.length]);
    } else {
      header = Buffer.alloc(4);
      header[0] = first;
      header[1] = 126;
      header.writeUInt16BE(buf.length, 2);
    }
    return Buffer.concat([header, buf]);
  }

  let srvBuf = Buffer.alloc(0);
  let upgraded = false;
  let sawPong = false;

  clientToServer.on("data", (chunk) => {
    srvBuf = Buffer.concat([srvBuf, chunk]);
    if (!upgraded) {
      const idx = srvBuf.indexOf("\r\n\r\n");
      if (idx === -1) return;
      const reqText = srvBuf.subarray(0, idx).toString("utf8");
      srvBuf = srvBuf.subarray(idx + 4);
      assert.match(reqText, /^GET \/rpc HTTP\/1\.1/);
      const keyMatch = /Sec-WebSocket-Key:\s*(\S+)/i.exec(reqText);
      assert.ok(keyMatch);
      const accept = crypto
        .createHash("sha1")
        .update(keyMatch[1] + "258EAFA5-E914-47DA-95CA-C5AB0DC85B11")
        .digest("base64");
      serverToClient.write(
        `HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Accept: ${accept}\r\n\r\n`
      );
      upgraded = true;
    }

    while (upgraded && srvBuf.length >= 2) {
      const opcode = srvBuf[0] & 0x0f;
      const masked = (srvBuf[1] & 0x80) !== 0;
      let len = srvBuf[1] & 0x7f;
      let off = 2;
      if (len === 126) {
        if (srvBuf.length < 4) return;
        len = srvBuf.readUInt16BE(2);
        off = 4;
      }
      const maskLen = masked ? 4 : 0;
      if (srvBuf.length < off + maskLen + len) return;
      const mask = masked ? srvBuf.subarray(off, off + 4) : null;
      const raw = srvBuf.subarray(off + maskLen, off + maskLen + len);
      const data = Buffer.alloc(len);
      for (let i = 0; i < len; i++) data[i] = masked ? raw[i] ^ mask[i & 3] : raw[i];
      srvBuf = srvBuf.subarray(off + maskLen + len);

      if (opcode === 0xA) {
        sawPong = true;
        continue;
      }
      if (opcode === 0x1) {
        const msg = JSON.parse(data.toString("utf8"));
        if (msg.method === "initialize") {
          const respStr = JSON.stringify({ id: msg.id, result: { userAgent: "mock-ws/0.177.1" } });
          // Send Ping + fragmented 2-part text frame to verify control + fragmentation handling
          serverToClient.write(makeServerFrame(0x9, "hi", true));
          serverToClient.write(makeServerFrame(0x1, respStr.slice(0, 12), false));
          serverToClient.write(makeServerFrame(0x0, respStr.slice(12), true));
        } else if (msg.method === "thread/loaded/list") {
          serverToClient.write(makeServerFrame(0x1, JSON.stringify({ id: msg.id, result: { data: ["t1"] } }), true));
        }
      }
    }
  });

  const client = new AppServerClient();
  await client._connectViaWebSocketStream(clientSide, "unix-ws");
  const loaded = await client.request("thread/loaded/list", {});
  assert.deepEqual(loaded.data, ["t1"]);
  assert.equal(sawPong, true);
  client.close();
});

test("E2E watcher-daemon falls back to thread/queue/add + desktop wake when Codex Desktop holds active writer lock", async () => {
  const tmpDir = makeTmpDir("limit-continuer-desktop-wake-");
  const mockServerScript = path.join(tmpDir, "mock-desktop-locked-server.mjs");
  const mockWakeScript = path.join(tmpDir, "mock-wake.sh");
  const controlFile = path.join(tmpDir, "control.json");
  const wakeLogFile = path.join(tmpDir, "wake-log.jsonl");

  const startSec = Math.floor(Date.now() / 1000);
  fs.writeFileSync(
    controlFile,
    JSON.stringify(
      {
        ordinaryUsageAllowed: true,
        queues: {},
        goalTurnsExecuted: 0,
        threads: {
          "desk-goal": {
            id: "desk-goal",
            name: "Desktop Locked Goal",
            cwd: tmpDir,
            updatedAt: startSec + 5,
            status: { type: "idle" },
            parentThreadId: null,
            ephemeral: false,
            goal: {
              threadId: "desk-goal",
              objective: "继续完成证明！",
              status: "usageLimited",
              tokenBudget: null,
              tokensUsed: 100,
              timeUsedSeconds: 10,
              createdAt: startSec + 1,
              updatedAt: startSec + 5,
            },
            turns: [
              {
                id: "turn-old-goal",
                status: "failed",
                completedAt: startSec + 5,
                error: { codexErrorInfo: "usageLimitExceeded", message: "limit" },
                items: [],
              },
            ],
          },
          "desk-chat": {
            id: "desk-chat",
            name: "Desktop Locked Chat",
            cwd: tmpDir,
            updatedAt: startSec + 4,
            status: { type: "idle" },
            parentThreadId: null,
            ephemeral: false,
            goal: null,
            turns: [
              {
                id: "turn-old-chat",
                status: "failed",
                completedAt: startSec + 4,
                error: { codexErrorInfo: "usageLimitExceeded", message: "limit" },
                items: [
                  {
                    type: "userMessage",
                    id: "u1",
                    clientId: null,
                    content: [{ type: "text", text: "帮我检查 PR", text_elements: [] }],
                  },
                ],
              },
            ],
          },
        },
      },
      null,
      2
    )
  );

  // Mock wake script simulates Codex Desktop waking, draining thread/queue, running the turn, and completing goal on turn 2
  const wakeCode = `#!/bin/sh
"${process.execPath}" -e '
const fs = require("node:fs");
const tid = process.argv[1];
const ctrlPath = process.env.MOCK_CONTROL_FILE;
const wakeLog = process.env.MOCK_WAKE_LOG;
const ctrl = JSON.parse(fs.readFileSync(ctrlPath, "utf8"));
const q = ctrl.queues[tid] || [];
if (q.length === 0) process.exit(0);
const item = q.shift();
ctrl.queues[tid] = q;
const t = ctrl.threads[tid];
const turnId = "turn-woken-" + Date.now() + "-" + Math.random().toString(16).slice(2, 6);
t.turns.push({
  id: turnId,
  status: "completed",
  completedAt: Math.floor(Date.now() / 1000),
  error: null,
  items: [{ type: "agentMessage", id: "a", text: "done" }]
});
if (tid === "desk-goal" && t.goal) {
  ctrl.goalTurnsExecuted += 1;
  if (ctrl.goalTurnsExecuted >= 2) {
    t.goal.status = "complete";
  }
}
fs.writeFileSync(ctrlPath, JSON.stringify(ctrl, null, 2));
fs.appendFileSync(wakeLog, JSON.stringify({ tid, input: item.input, goalTurnsExecuted: ctrl.goalTurnsExecuted }) + "\\n");
' "$1"
`;
  fs.writeFileSync(mockWakeScript, wakeCode);
  fs.chmodSync(mockWakeScript, 0o755);

  const mockServerCode = `
import fs from "node:fs";
import readline from "node:readline";
const controlPath = process.env.MOCK_CONTROL_FILE;
const readCtrl = () => JSON.parse(fs.readFileSync(controlPath, "utf8"));
const writeCtrl = (d) => fs.writeFileSync(controlPath, JSON.stringify(d, null, 2));
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  const msg = JSON.parse(trimmed);
  if (msg.id == null) return;
  const { id, method, params = {} } = msg;
  const ctrl = readCtrl();

  if (method === "initialize") {
    send({ id, result: { userAgent: "mock-locked/0.177.1" } });
    return;
  }
  if (method === "thread/list") {
    send({ id, result: { data: Object.values(ctrl.threads).map(({ goal, turns, ...t }) => ({ ...t, turns: [] })), nextCursor: null } });
    return;
  }
  if (method === "thread/loaded/list") {
    send({ id, result: { data: Object.keys(ctrl.threads), nextCursor: null } });
    return;
  }
  if (method === "thread/read") {
    const t = ctrl.threads[params.threadId];
    if (!t) return send({ id, error: { code: -32000, message: "not found" } });
    const { goal, turns, ...meta } = t;
    return send({ id, result: { thread: { ...meta, turns: [] } } });
  }
  if (method === "thread/goal/get") {
    return send({ id, result: { goal: ctrl.threads[params.threadId]?.goal || null } });
  }
  if (method === "thread/turns/list") {
    const t = ctrl.threads[params.threadId];
    const turns = t?.turns ? [...t.turns].reverse().slice(0, params.limit || 10) : [];
    return send({ id, result: { data: turns, nextCursor: null, backwardsCursor: null } });
  }
  if (method === "account/rateLimits/read") {
    return send({ id, result: { ordinaryUsageAllowed: ctrl.ordinaryUsageAllowed, rateLimits: {}, rateLimitsByLimitId: null } });
  }
  if (method === "thread/resume" || method === "thread/goal/set") {
    return send({ id, error: { code: -32600, message: "thread " + params.threadId + " already has an active writer" } });
  }
  if (method === "thread/queue/list") {
    return send({ id, result: { data: ctrl.queues[params.threadId] || [], nextCursor: null } });
  }
  if (method === "thread/queue/add") {
    const q = ctrl.queues[params.threadId] || [];
    const sub = { id: "q-" + Date.now() + "-" + Math.random().toString(16).slice(2, 6), input: params.input, clientUserMessageId: params.clientUserMessageId };
    q.push(sub);
    ctrl.queues[params.threadId] = q;
    writeCtrl(ctrl);
    return send({ id, result: { queuedSubmission: sub } });
  }
  send({ id, error: { code: -32601, message: "unknown " + method } });
});
`;
  fs.writeFileSync(mockServerScript, mockServerCode);

  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFile = path.join(stateDir, "state.json");
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      version: 1,
      activatedAtSec: startSec,
      baselineInitialized: true,
      ignoredTurnIds: [],
      ignoredGoalMarkers: {},
      trackedThreads: {},
      pendingQueue: {},
      history: [],
      lastRateLimitCheck: null,
      config: { ...DEFAULT_CONFIG, cooldownBufferSec: 0, pollIntervalSec: 1, sweepIntervalSec: 1 },
    })
  );

  const daemonProc = spawn(process.execPath, [path.join(PLUGIN_SRC, "watcher-daemon.mjs")], {
    env: {
      ...process.env,
      CODEX_HOME: tmpDir,
      LIMIT_CONTINUER_STATE_DIR: stateDir,
      LIMIT_CONTINUER_APP_SERVER_CMD: process.execPath,
      LIMIT_CONTINUER_APP_SERVER_ARGS: JSON.stringify([mockServerScript]),
      LIMIT_CONTINUER_WAKE_CMD: mockWakeScript,
      LIMIT_CONTINUER_DISABLE_OSASCRIPT: "1",
      LIMIT_CONTINUER_TURN_POLL_MS: "80",
      LIMIT_CONTINUER_QUEUE_WAKE_RETRY_MS: "2500",
      LIMIT_CONTINUER_QUEUE_WAKE_TIMEOUT_MS: "6000",
      MOCK_CONTROL_FILE: controlFile,
      MOCK_WAKE_LOG: wakeLogFile,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForCondition(() => {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return Object.keys(s.pendingQueue).length === 0 && s.history.length >= 3;
    }, 15000);

    const wakes = fs
      .readFileSync(wakeLogFile, "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));

    // Goal ran first (step 1), then chat, then goal step 2 completed the goal (or goal step 1 & 2 before/around chat)
    const goalWakes = wakes.filter((w) => w.tid === "desk-goal");
    const chatWakes = wakes.filter((w) => w.tid === "desk-chat");
    assert.equal(goalWakes.length, 2, "Desktop-locked /goal should run until update_goal sets status=complete");
    assert.equal(chatWakes.length, 1, "Desktop-locked chat should run once");
    assert.equal(wakes[0].tid, "desk-goal", "/goal should have priority over chat");
    assert.match(goalWakes[0].input[0].text, /继续完成证明/);
    assert.equal(chatWakes[0].input[0].text, "帮我检查 PR");
  } finally {
    daemonProc.kill("SIGTERM");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("watcher-daemon records ignore markers after maxConsecutiveRetries and does not infinite-loop", async () => {
  const tmpDir = makeTmpDir("limit-continuer-maxretry-");
  const mockServerScript = path.join(tmpDir, "mock-err-server.mjs");
  const startSec = Math.floor(Date.now() / 1000);

  const mockCode = `
import readline from "node:readline";
const send = (o) => process.stdout.write(JSON.stringify(o) + "\\n");
const startSec = ${startSec};
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  const t = line.trim();
  if (!t) return;
  const msg = JSON.parse(t);
  if (msg.id == null) return;
  const { id, method } = msg;
  if (method === "initialize") return send({ id, result: { userAgent: "mock-err" } });
  if (method === "thread/list") {
    return send({ id, result: { data: [{ id: "bad-t", name: "Bad", cwd: "/tmp", updatedAt: startSec + 5, status: { type: "idle" }, parentThreadId: null, ephemeral: false, turns: [] }], nextCursor: null } });
  }
  if (method === "thread/loaded/list") return send({ id, result: { data: ["bad-t"], nextCursor: null } });
  if (method === "thread/read") return send({ id, result: { thread: { id: "bad-t", name: "Bad", cwd: "/tmp", updatedAt: startSec + 5, status: { type: "idle" }, parentThreadId: null, ephemeral: false, turns: [] } } });
  if (method === "thread/goal/get") return send({ id, result: { goal: { threadId: "bad-t", objective: "x", status: "usageLimited", updatedAt: startSec + 5 } } });
  if (method === "thread/turns/list") return send({ id, result: { data: [{ id: "bad-turn", status: "failed", completedAt: startSec + 5, error: { codexErrorInfo: "usageLimitExceeded", message: "limit" }, items: [] }], nextCursor: null } });
  if (method === "account/rateLimits/read") return send({ id, result: { ordinaryUsageAllowed: true, rateLimits: {}, rateLimitsByLimitId: null } });
  if (method === "thread/resume") return send({ id, error: { code: -32000, message: "simulated fatal error" } });
  send({ id, error: { code: -32601, message: "unknown" } });
});
`;
  fs.writeFileSync(mockServerScript, mockCode);

  const stateDir = path.join(tmpDir, "state");
  fs.mkdirSync(stateDir, { recursive: true });
  const stateFile = path.join(stateDir, "state.json");
  fs.writeFileSync(
    stateFile,
    JSON.stringify({
      version: 1,
      activatedAtSec: startSec,
      baselineInitialized: true,
      ignoredTurnIds: [],
      ignoredGoalMarkers: {},
      trackedThreads: {},
      pendingQueue: {},
      history: [],
      lastRateLimitCheck: null,
      config: { ...DEFAULT_CONFIG, cooldownBufferSec: 0, pollIntervalSec: 1, sweepIntervalSec: 1, maxConsecutiveRetries: 2 },
    })
  );

  const daemonProc = spawn(process.execPath, [path.join(PLUGIN_SRC, "watcher-daemon.mjs")], {
    env: {
      ...process.env,
      CODEX_HOME: tmpDir,
      LIMIT_CONTINUER_STATE_DIR: stateDir,
      LIMIT_CONTINUER_APP_SERVER_CMD: process.execPath,
      LIMIT_CONTINUER_APP_SERVER_ARGS: JSON.stringify([mockServerScript]),
      LIMIT_CONTINUER_DISABLE_OSASCRIPT: "1",
      LIMIT_CONTINUER_ERROR_BACKOFF_BASE_SEC: "0",
    },
    stdio: ["ignore", "pipe", "pipe"],
  });

  try {
    await waitForCondition(() => {
      const s = JSON.parse(fs.readFileSync(stateFile, "utf8"));
      return s.history.length === 1 && Object.keys(s.pendingQueue).length === 0;
    }, 10000);

    // Wait an extra sweep cycle to confirm it is NOT re-queued!
    await new Promise((r) => setTimeout(r, 1500));
    const finalState = JSON.parse(fs.readFileSync(stateFile, "utf8"));
    assert.equal(finalState.history.length, 1);
    assert.equal(finalState.history[0].outcome, "failed");
    assert.equal(Object.keys(finalState.pendingQueue).length, 0);
    assert.equal(finalState.ignoredGoalMarkers["bad-t"], startSec + 5);
    assert.ok(finalState.ignoredTurnIds.includes("bad-turn"));
  } finally {
    daemonProc.kill("SIGTERM");
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test("notifier buildOsascriptArgs preserves UTF-8 Chinese and special characters via osascript argv", () => {
  const title = "Codex Limit Continuer";
  const subtitle = "已通过桌面端唤醒 /goal 任务";
  const message = "接取任务并开始工作 \"-e\" \\test";
  const echoScript = [
    "on run argv",
    "  return (item 1 of argv) & \"|\" & (item 2 of argv) & \"|\" & (item 3 of argv)",
    "end run",
  ].join("\n");

  const args = buildOsascriptArgs({ title, subtitle, message, script: echoScript });
  assert.deepEqual(args, ["-e", echoScript, "--", title, subtitle, message]);

  if (process.platform === "darwin") {
    const res = spawnSync("/usr/bin/osascript", args, {
      env: {},
      encoding: "utf8",
    });
    assert.equal(res.status, 0, `osascript failed: ${res.stderr}`);
    assert.equal(res.stdout.trim(), `${title}|${subtitle}|${message}`);
  }
});
