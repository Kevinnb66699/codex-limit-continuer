import crypto from "node:crypto";
import fs from "node:fs";
import { spawn } from "node:child_process";
import { getPaths } from "./paths.mjs";
import {
  buildResumePlan,
  evaluateRateLimitRecovery,
  isActiveWriterError,
  isQuotaOrRateLimitError,
  sortQueueEntries,
} from "./core.mjs";
import {
  addIgnoredTurnId,
  appendHistory,
  ensureStateDir,
  loadState,
  updateState,
} from "./state-store.mjs";
import { isPidAlive, readPidFile } from "./daemon-control.mjs";
import { AppServerClient } from "./app-server-client.mjs";
import { sendNotification } from "./notifier.mjs";

const GOAL_SETTLE_MS = Math.max(
  50,
  Number.parseInt(process.env.LIMIT_CONTINUER_GOAL_SETTLE_MS || "1200", 10) || 1200
);
const TURN_POLL_MS = Math.max(
  50,
  Number.parseInt(process.env.LIMIT_CONTINUER_TURN_POLL_MS || "2000", 10) || 2000
);
const QUEUE_WAKE_RETRY_MS = Math.max(
  100,
  Number.parseInt(process.env.LIMIT_CONTINUER_QUEUE_WAKE_RETRY_MS || "15000", 10) || 15000
);
const QUEUE_WAKE_TIMEOUT_MS = Math.max(
  300,
  Number.parseInt(process.env.LIMIT_CONTINUER_QUEUE_WAKE_TIMEOUT_MS || "45000", 10) || 45000
);
const ERROR_BACKOFF_BASE_SEC = Math.max(
  0,
  Number.parseInt(process.env.LIMIT_CONTINUER_ERROR_BACKOFF_BASE_SEC ?? "60", 10)
);

function nowSec() {
  return Math.floor(Date.now() / 1000);
}

function log(msg) {
  const ts = new Date().toISOString();
  process.stdout.write(`[${ts}] [watcher:${process.pid}] ${msg}\n`);
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function acquirePidOwnership() {
  ensureStateDir();
  const { pidFile } = getPaths();
  const existing = readPidFile();
  if (existing && existing !== process.pid && isPidAlive(existing)) {
    return false;
  }
  fs.writeFileSync(pidFile, `${process.pid}\n`, "utf8");
  return true;
}

function releasePidOwnership() {
  const { pidFile } = getPaths();
  const current = readPidFile();
  if (current === process.pid) {
    try {
      fs.unlinkSync(pidFile);
    } catch {
      // ignore
    }
  }
}

class WatcherDaemon {
  constructor() {
    this.client = null;
    this.shuttingDown = false;
    this.tickInProgress = false;
    this.tickRequested = false;
    this.resumingThreadId = null;
    this.timer = null;
    this.reconnectDelayMs = 2000;
    this.turnWaiters = new Map(); // threadId -> { resolve }
  }

  async start() {
    if (!acquirePidOwnership()) {
      log("another watcher daemon is already running; exiting");
      return;
    }

    process.on("SIGTERM", () => this.shutdown("SIGTERM"));
    process.on("SIGINT", () => this.shutdown("SIGINT"));
    process.on("SIGUSR1", () => {
      log("received SIGUSR1 wakeup");
      this.scheduleTick(50);
    });

    // Ensure state.json exists right on startup
    updateState((s) => s);
    log("watcher daemon started");

    await this.connectLoop();
  }

  shutdown(signal) {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    log(`shutting down on ${signal}`);
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    if (this.client) {
      this.client.close();
      this.client = null;
    }
    releasePidOwnership();
    process.exit(0);
  }

  async connectLoop() {
    while (!this.shuttingDown) {
      const client = new AppServerClient({ logger: log });
      this.client = client;

      client.on("notification", (method, params) => this.handleNotification(method, params));

      const closedPromise = new Promise((resolve) => {
        client.once("close", (reason) => resolve(reason));
      });

      try {
        await client.connect();
        this.reconnectDelayMs = 2000;
        await this.initializeBaselineIfNeeded();
        await this.runTick("connected");
        const reason = await closedPromise;
        if (!this.shuttingDown) {
          log(`app-server disconnected (${reason}); reconnecting in ${this.reconnectDelayMs}ms`);
        }
      } catch (err) {
        log(`failed to connect to app-server: ${err.message}; retrying in ${this.reconnectDelayMs}ms`);
      }

      if (this.timer) {
        clearTimeout(this.timer);
        this.timer = null;
      }

      if (!this.shuttingDown) {
        await sleep(this.reconnectDelayMs);
        this.reconnectDelayMs = Math.min(15000, this.reconnectDelayMs * 2);
      }
    }
  }

  handleNotification(method, params) {
    if (method === "turn/completed") {
      const threadId = params?.threadId;
      const turn = params?.turn;
      if (threadId && this.turnWaiters.has(threadId)) {
        const waiter = this.turnWaiters.get(threadId);
        this.turnWaiters.delete(threadId);
        waiter.resolve(turn || null);
      }
      if (turn?.status === "failed" && isQuotaOrRateLimitError(turn.error)) {
        log(`observed quota-failed turn/completed for thread ${threadId}`);
        this.scheduleTick(100);
      }
      return;
    }

    if (method === "thread/goal/updated") {
      const goal = params?.goal;
      if (goal?.status === "usageLimited") {
        log(`observed goal usageLimited for thread ${params?.threadId || goal.threadId}`);
        this.scheduleTick(100);
      }
      return;
    }

    if (method === "account/rateLimits/updated") {
      const state = loadState();
      if (Object.keys(state.pendingQueue).length > 0) {
        this.scheduleTick(200);
      }
    }
  }

  scheduleTick(delayMs) {
    if (this.shuttingDown) return;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.timer = setTimeout(() => {
      this.timer = null;
      this.runTick("timer");
    }, Math.max(50, delayMs));
  }

  async initializeBaselineIfNeeded() {
    const state = loadState();
    if (state.baselineInitialized) return;

    log("initializing baseline snapshot of pre-existing threads");
    const candidateIds = new Set();

    try {
      const listRes = await this.client.request("thread/list", {
        limit: 50,
        archived: false,
        sortKey: "updated_at",
        sortDirection: "desc",
      });
      for (const t of listRes?.data || []) {
        if (t?.id) candidateIds.add(t.id);
      }
    } catch (err) {
      log(`baseline thread/list warning: ${err.message}`);
    }

    try {
      const loadedRes = await this.client.request("thread/loaded/list", {});
      for (const id of loadedRes?.data || []) {
        if (id) candidateIds.add(id);
      }
    } catch (err) {
      log(`baseline thread/loaded/list warning: ${err.message}`);
    }

    const ignoredTurns = [];
    const ignoredGoals = {};

    for (const threadId of candidateIds) {
      try {
        const goalRes = await this.client.request("thread/goal/get", { threadId });
        if (goalRes?.goal?.status === "usageLimited") {
          ignoredGoals[threadId] = goalRes.goal.updatedAt ?? nowSec();
        }
      } catch {
        // ignore threads without goal support
      }

      try {
        const turnsRes = await this.client.request("thread/turns/list", {
          threadId,
          limit: 1,
          sortDirection: "desc",
          itemsView: "summary",
        });
        const latest = turnsRes?.data?.[0];
        if (latest?.status === "failed" && latest.id) {
          ignoredTurns.push(latest.id);
        }
      } catch {
        // ignore unreadable threads
      }
    }

    updateState((s) => {
      for (const tid of ignoredTurns) addIgnoredTurnId(s, tid);
      Object.assign(s.ignoredGoalMarkers, ignoredGoals);
      s.baselineInitialized = true;
      return s;
    });

    log(
      `baseline initialized: ignored ${ignoredTurns.length} pre-existing failed turn(s) and ${Object.keys(ignoredGoals).length} pre-existing usageLimited goal(s)`
    );
  }

  async runTick(source) {
    if (this.shuttingDown || !this.client || !this.client.connected) return;
    if (this.tickInProgress) {
      this.tickRequested = true;
      return;
    }

    this.tickInProgress = true;
    let nextDelaySec = loadState().config.sweepIntervalSec;

    try {
      await this.scanCandidates();
      const recoveryDelaySec = await this.processPendingQueue();
      if (Number.isFinite(recoveryDelaySec) && recoveryDelaySec > 0) {
        nextDelaySec = Math.min(nextDelaySec, recoveryDelaySec);
      }
    } catch (err) {
      log(`tick (${source}) error: ${err.message}`);
    } finally {
      this.tickInProgress = false;
      if (this.tickRequested) {
        this.tickRequested = false;
        this.scheduleTick(100);
      } else {
        this.scheduleTick(nextDelaySec * 1000);
      }
    }
  }

  async scanCandidates() {
    const state = loadState();
    const candidates = new Map(); // threadId -> Thread summary (if known)

    for (const threadId of Object.keys(state.pendingQueue)) {
      candidates.set(threadId, null);
    }

    for (const [threadId, info] of Object.entries(state.trackedThreads)) {
      if ((info?.lastSeenAtSec || 0) >= state.activatedAtSec) {
        candidates.set(threadId, null);
      }
    }

    try {
      const loadedRes = await this.client.request("thread/loaded/list", {});
      for (const id of loadedRes?.data || []) {
        if (id && !candidates.has(id)) candidates.set(id, null);
      }
    } catch (err) {
      log(`thread/loaded/list error: ${err.message}`);
    }

    try {
      const listRes = await this.client.request("thread/list", {
        limit: 20,
        archived: false,
        sortKey: "updated_at",
        sortDirection: "desc",
      });
      for (const t of listRes?.data || []) {
        if (!t?.id) continue;
        if (t.updatedAt >= state.activatedAtSec || candidates.has(t.id)) {
          candidates.set(t.id, t);
        }
      }
    } catch (err) {
      log(`thread/list error: ${err.message}`);
    }

    for (const [threadId, summary] of candidates.entries()) {
      if (threadId === this.resumingThreadId) continue;
      await this.inspectThread(threadId, summary);
    }
  }

  async inspectThread(threadId, summary) {
    let thread = summary;
    try {
      const readRes = await this.client.request("thread/read", { threadId });
      if (readRes?.thread) thread = readRes.thread;
    } catch {
      // If thread was deleted/archived and is in queue, clean it up
      updateState((s) => {
        delete s.pendingQueue[threadId];
        return s;
      });
      return;
    }

    if (!thread || thread.parentThreadId != null || thread.ephemeral === true) {
      return;
    }

    let goal = null;
    try {
      const goalRes = await this.client.request("thread/goal/get", { threadId });
      goal = goalRes?.goal || null;
    } catch {
      goal = null;
    }

    let latestTurn = null;
    try {
      const turnsRes = await this.client.request("thread/turns/list", {
        threadId,
        limit: 1,
        sortDirection: "desc",
        itemsView: "full",
      });
      latestTurn = turnsRes?.data?.[0] || null;
    } catch {
      latestTurn = null;
    }

    const current = loadState();
    const existing = current.pendingQueue[threadId];

    // Dequeue if user manually resumed, completed, paused, or cleared
    if (existing) {
      const isActive = thread.status?.type === "active";
      const goalNoLongerLimited =
        existing.mode === "goal" && (!goal || (goal.status !== "usageLimited" && goal.status !== "active"));
      const chatMovedOn =
        existing.mode === "chat" &&
        latestTurn &&
        latestTurn.id !== existing.failedTurnId &&
        latestTurn.status === "completed";

      if (isActive || goalNoLongerLimited || chatMovedOn) {
        log(`dequeuing thread ${threadId} (active=${isActive}, goalDone=${goalNoLongerLimited}, chatMovedOn=${chatMovedOn})`);
        updateState((s) => {
          delete s.pendingQueue[threadId];
          return s;
        });
        return;
      }
    }

    const now = nowSec();
    const isTrackedAfterActivation =
      (current.trackedThreads[threadId]?.lastSeenAtSec || 0) >= current.activatedAtSec;

    // 1. Check Goal usageLimited
    if (goal && goal.status === "usageLimited") {
      const goalUpdatedAt = Number.isFinite(goal.updatedAt) ? goal.updatedAt : now;
      const isPreExistingBaseline = current.ignoredGoalMarkers[threadId] === goalUpdatedAt;
      const isNewAfterActivation =
        goalUpdatedAt >= current.activatedAtSec ||
        (thread.updatedAt >= current.activatedAtSec && !isPreExistingBaseline) ||
        (isTrackedAfterActivation && !isPreExistingBaseline);

      if (!isPreExistingBaseline && isNewAfterActivation) {
        const plan = buildResumePlan({ goal, failedTurn: latestTurn, config: current.config });
        updateState((s) => {
          const prev = s.pendingQueue[threadId];
          const sameEvent = prev && prev.mode === "goal" && prev.goalUpdatedAt === goalUpdatedAt;
          s.pendingQueue[threadId] = {
            threadId,
            title: thread.name || thread.preview || threadId,
            cwd: thread.cwd || null,
            mode: "goal",
            strategy: plan.strategy,
            objective: goal.objective || "",
            failedTurnId: latestTurn?.status === "failed" ? latestTurn.id : null,
            goalUpdatedAt,
            threadUpdatedAtSec: thread.updatedAt || now,
            detectedAtSec: sameEvent ? prev.detectedAtSec : now,
            earliestRetryAfterSec: sameEvent
              ? prev.earliestRetryAfterSec
              : now + s.config.cooldownBufferSec,
            retryCount: sameEvent ? prev.retryCount : 0,
            desktopGoalTurns: sameEvent ? prev.desktopGoalTurns || 0 : 0,
            lastError: latestTurn?.error?.message || "Goal hit usage limits",
          };
          return s;
        });
        if (!existing) {
          log(`queued /goal thread ${threadId} (${goal.objective || "no objective"})`);
        }
      }
      return;
    }

    // 2. Check normal chat failed turn due to quota/rate limit
    const goalBlocksChatMode = goal && goal.status !== "complete";
    if (!goalBlocksChatMode && latestTurn && latestTurn.status === "failed" && isQuotaOrRateLimitError(latestTurn.error)) {
      const turnTs = latestTurn.completedAt ?? latestTurn.startedAt ?? thread.updatedAt ?? now;
      const isIgnored = current.ignoredTurnIds.includes(latestTurn.id);
      const isNewAfterActivation = turnTs >= current.activatedAtSec || isTrackedAfterActivation;

      if (!isIgnored && isNewAfterActivation) {
        const plan = buildResumePlan({ goal: null, failedTurn: latestTurn, config: current.config });
        updateState((s) => {
          const prev = s.pendingQueue[threadId];
          const sameEvent = prev && prev.mode === "chat" && prev.failedTurnId === latestTurn.id;
          s.pendingQueue[threadId] = {
            threadId,
            title: thread.name || thread.preview || threadId,
            cwd: thread.cwd || null,
            mode: "chat",
            strategy: plan.strategy,
            objective: null,
            failedTurnId: latestTurn.id,
            goalUpdatedAt: null,
            threadUpdatedAtSec: thread.updatedAt || now,
            detectedAtSec: sameEvent ? prev.detectedAtSec : now,
            earliestRetryAfterSec: sameEvent
              ? prev.earliestRetryAfterSec
              : now + s.config.cooldownBufferSec,
            retryCount: sameEvent ? prev.retryCount : 0,
            lastError: latestTurn.error?.message || String(latestTurn.error?.codexErrorInfo || "quota limit"),
          };
          return s;
        });
        if (!existing) {
          log(`queued chat thread ${threadId} (strategy=${plan.strategy}, turn=${latestTurn.id})`);
        }
      }
    }
  }

  async readRateLimitsSafe() {
    try {
      return await this.client.request("account/rateLimits/read", {});
    } catch (err) {
      log(`account/rateLimits/read warning: ${err.message}`);
      return null;
    }
  }

  async processPendingQueue() {
    const state = loadState();
    if (state.config.paused) return state.config.pollIntervalSec;

    const entries = sortQueueEntries(Object.values(state.pendingQueue));
    if (entries.length === 0) return state.config.sweepIntervalSec;

    const rateLimits = await this.readRateLimitsSafe();
    const now = nowSec();
    const evaluation = evaluateRateLimitRecovery(
      rateLimits,
      now,
      entries[0].earliestRetryAfterSec,
      state.config,
      entries[0].knownResetsAtSec || 0
    );

    updateState((s) => {
      s.lastRateLimitCheck = {
        checkedAtSec: now,
        ordinaryUsageAllowed: rateLimits?.ordinaryUsageAllowed ?? null,
        recovered: evaluation.recovered,
        reason: evaluation.reason,
        resetsAtSec: evaluation.resetsAtSec,
      };
      if (!evaluation.recovered && Number.isFinite(evaluation.resetsAtSec) && evaluation.resetsAtSec > now) {
        for (const item of Object.values(s.pendingQueue)) {
          item.knownResetsAtSec = Math.max(item.knownResetsAtSec || 0, evaluation.resetsAtSec);
        }
      }
      return s;
    });

    if (!evaluation.recovered) {
      const waitSec = Math.max(1, (evaluation.nextCheckAtSec || now + state.config.pollIntervalSec) - now);
      log(
        `quota not ready (${evaluation.reason}${evaluation.resetsAtSec ? `, resetsAt=${evaluation.resetsAtSec}` : ""}); ${entries.length} thread(s) waiting, next check in ${waitSec}s`
      );
      return waitSec;
    }

    log(`quota recovered (${evaluation.reason}); starting serial resumption of ${entries.length} thread(s)`);

    for (let i = 0; i < entries.length; i++) {
      if (this.shuttingDown) break;
      const entry = entries[i];

      const latestState = loadState();
      if (latestState.config.paused || !latestState.pendingQueue[entry.threadId]) {
        continue;
      }

      // Re-check quota before each subsequent thread in the serial batch
      if (i > 0) {
        const recheckLimits = await this.readRateLimitsSafe();
        const recheckNow = nowSec();
        const recheckEval = evaluateRateLimitRecovery(
          recheckLimits,
          recheckNow,
          entry.earliestRetryAfterSec,
          latestState.config,
          entry.knownResetsAtSec || 0
        );
        updateState((s) => {
          s.lastRateLimitCheck = {
            checkedAtSec: recheckNow,
            ordinaryUsageAllowed: recheckLimits?.ordinaryUsageAllowed ?? null,
            recovered: recheckEval.recovered,
            reason: recheckEval.reason,
            resetsAtSec: recheckEval.resetsAtSec,
          };
          return s;
        });
        if (!recheckEval.recovered) {
          log(`quota no longer available before resuming next thread ${entry.threadId}; stopping serial batch`);
          return Math.max(1, (recheckEval.nextCheckAtSec || recheckNow + latestState.config.pollIntervalSec) - recheckNow);
        }
      }

      const outcome = await this.resumeSingleThread(entry);
      if (outcome === "quota_hit_again") {
        log(`quota exhausted again while resuming ${entry.threadId}; pausing remaining queue`);
        return latestState.config.pollIntervalSec;
      }
    }

    return loadState().config.sweepIntervalSec;
  }

  async resumeSingleThread(entry) {
    const { threadId } = entry;
    this.resumingThreadId = threadId;

    try {
      const state = loadState();
      let thread;
      try {
        const readRes = await this.client.request("thread/read", { threadId });
        thread = readRes?.thread;
      } catch (err) {
        log(`cannot read thread ${threadId} before resume: ${err.message}; dequeuing`);
        updateState((s) => {
          delete s.pendingQueue[threadId];
          return s;
        });
        return "skipped";
      }

      if (!thread || thread.status?.type === "active") {
        log(`thread ${threadId} is already active or missing; dequeuing`);
        updateState((s) => {
          delete s.pendingQueue[threadId];
          return s;
        });
        return "skipped";
      }

      let goal = null;
      try {
        const goalRes = await this.client.request("thread/goal/get", { threadId });
        goal = goalRes?.goal || null;
      } catch {
        goal = null;
      }

      let latestTurn = null;
      try {
        const turnsRes = await this.client.request("thread/turns/list", {
          threadId,
          limit: 1,
          sortDirection: "desc",
          itemsView: "full",
        });
        latestTurn = turnsRes?.data?.[0] || null;
      } catch {
        latestTurn = null;
      }

      if (entry.mode === "goal" && (!goal || goal.status !== "usageLimited")) {
        log(`goal thread ${threadId} is no longer usageLimited (status=${goal?.status}); dequeuing`);
        updateState((s) => {
          delete s.pendingQueue[threadId];
          return s;
        });
        return "skipped";
      }

      if (entry.mode === "chat" && latestTurn && latestTurn.id !== entry.failedTurnId && latestTurn.status === "completed") {
        log(`chat thread ${threadId} already progressed past failed turn; dequeuing`);
        updateState((s) => {
          delete s.pendingQueue[threadId];
          return s;
        });
        return "skipped";
      }

      const plan = buildResumePlan({ goal, failedTurn: latestTurn, config: state.config });
      const preTurnId = latestTurn?.id || null;

      let finishedTurn = null;
      let usedQueueWake = false;

      try {
        // Ensure thread is loaded in app-server
        await this.client.request("thread/resume", { threadId, excludeTurns: true });

        const turnCompletedPromise = this.waitForTurnCompletion(threadId, state.config.serialTurnWaitTimeoutSec);

        if (plan.mode === "goal") {
          log(`resuming /goal thread ${threadId}: setting goal status=active`);
          await this.client.request("thread/goal/set", {
            threadId,
            status: "active",
            origin: "user",
          });

          // Verified Codex 0.174.0 behavior: thread/goal/set alone leaves idle thread idle; start turn if needed
          await sleep(GOAL_SETTLE_MS);
          let postSetStatus = "idle";
          try {
            const checkRead = await this.client.request("thread/read", { threadId });
            postSetStatus = checkRead?.thread?.status?.type || "idle";
          } catch {
            postSetStatus = "idle";
          }
          if (postSetStatus !== "active") {
            log(`starting resumed /goal turn for thread ${threadId}`);
            await this.client.request("turn/start", {
              threadId,
              input: plan.input,
            });
          }
        } else {
          log(`resuming chat thread ${threadId} with strategy=${plan.strategy}`);
          await this.client.request("turn/start", {
            threadId,
            input: plan.input,
          });
        }

        const label = entry.title || threadId;
        sendNotification({
          title: "Codex Limit Continuer",
          subtitle: plan.mode === "goal" ? "已自动恢复 /goal 任务" : "已自动继续会话",
          message: label.slice(0, 140),
          enabled: state.config.notificationsEnabled,
        });

        finishedTurn = await turnCompletedPromise;
      } catch (resumeErr) {
        this.turnWaiters.delete(threadId);
        if (!isActiveWriterError(resumeErr)) {
          throw resumeErr;
        }
        usedQueueWake = true;
        log(
          `thread ${threadId} has an active writer (e.g. Codex Desktop); switching to thread/queue/add + codex://threads/wake handoff`
        );
        finishedTurn = await this.resumeViaQueueWake({ entry, plan, preTurnId, state });
      }

      if (finishedTurn && finishedTurn.status === "failed" && isQuotaOrRateLimitError(finishedTurn.error)) {
        return await this.handleQuotaHitAgain({ entry, plan, finishedTurn, state });
      }

      if (usedQueueWake && plan.mode === "goal") {
        let postGoal = null;
        try {
          const postGoalRes = await this.client.request("thread/goal/get", { threadId });
          postGoal = postGoalRes?.goal || null;
        } catch {
          postGoal = null;
        }

        const completedSteps = (entry.desktopGoalTurns || 0) + 1;
        if (postGoal?.status === "usageLimited" && completedSteps < state.config.maxDesktopGoalTurns) {
          log(
            `desktop-woken /goal thread ${threadId} completed step ${completedSteps}/${state.config.maxDesktopGoalTurns} and is still incomplete; scheduling next step`
          );
          updateState((s) => {
            const cur = s.pendingQueue[threadId] || entry;
            s.pendingQueue[threadId] = {
              ...cur,
              failedTurnId: finishedTurn?.id || cur.failedTurnId,
              desktopGoalTurns: completedSteps,
              retryCount: 0,
              earliestRetryAfterSec: nowSec() + 3,
            };
            appendHistory(s, {
              threadId,
              title: entry.title,
              mode: "goal",
              strategy: "queue_wake_goal_step",
              outcome: "resumed_step",
            });
            return s;
          });
          return "resumed";
        }

        log(
          `desktop-woken /goal thread ${threadId} finished (status=${postGoal?.status || "cleared"}, steps=${completedSteps})`
        );
        updateState((s) => {
          if (entry.failedTurnId) addIgnoredTurnId(s, entry.failedTurnId);
          if (postGoal?.updatedAt != null) {
            s.ignoredGoalMarkers[threadId] = postGoal.updatedAt;
          } else if (entry.goalUpdatedAt != null) {
            s.ignoredGoalMarkers[threadId] = entry.goalUpdatedAt;
          }
          delete s.pendingQueue[threadId];
          appendHistory(s, {
            threadId,
            title: entry.title,
            mode: "goal",
            strategy: "resume_goal_queue_wake",
            outcome: "resumed",
          });
          return s;
        });
        return "resumed";
      }

      const finalStrategy = usedQueueWake ? `${plan.strategy}_queue_wake` : plan.strategy;
      log(`successfully resumed thread ${threadId} (mode=${plan.mode}, strategy=${finalStrategy})`);
      updateState((s) => {
        if (entry.failedTurnId) addIgnoredTurnId(s, entry.failedTurnId);
        delete s.pendingQueue[threadId];
        appendHistory(s, {
          threadId,
          title: entry.title,
          mode: plan.mode,
          strategy: finalStrategy,
          outcome: "resumed",
        });
        return s;
      });
      return "resumed";
    } catch (err) {
      log(`error resuming thread ${threadId}: ${err.message}`);
      const now = nowSec();
      updateState((s) => {
        const cur = s.pendingQueue[threadId];
        if (!cur) return s;
        const nextRetry = (cur.retryCount || 0) + 1;
        if (nextRetry >= s.config.maxConsecutiveRetries) {
          if (cur.failedTurnId) addIgnoredTurnId(s, cur.failedTurnId);
          if (cur.mode === "goal" && cur.goalUpdatedAt != null) {
            s.ignoredGoalMarkers[threadId] = cur.goalUpdatedAt;
          }
          delete s.pendingQueue[threadId];
          appendHistory(s, {
            threadId,
            title: cur.title,
            mode: cur.mode,
            strategy: cur.strategy,
            outcome: "failed",
            error: err.message,
          });
        } else {
          cur.retryCount = nextRetry;
          cur.earliestRetryAfterSec = now + ERROR_BACKOFF_BASE_SEC * nextRetry;
          cur.lastError = err.message;
        }
        return s;
      });
      return "error";
    } finally {
      this.turnWaiters.delete(threadId);
      this.resumingThreadId = null;
    }
  }

  async handleQuotaHitAgain({ entry, plan, finishedTurn, state }) {
    const { threadId } = entry;
    const postLimits = await this.readRateLimitsSafe();
    const postNow = nowSec();
    const postEval = evaluateRateLimitRecovery(postLimits, postNow, 0, state.config);
    const nextRetryCount = (entry.retryCount || 0) + 1;

    if (postLimits?.ordinaryUsageAllowed === true && nextRetryCount >= state.config.maxConsecutiveRetries) {
      log(`thread ${threadId} failed ${nextRetryCount} consecutive times despite ordinaryUsageAllowed=true; giving up`);
      updateState((s) => {
        addIgnoredTurnId(s, finishedTurn.id);
        if (entry.mode === "goal") {
          s.ignoredGoalMarkers[threadId] = entry.goalUpdatedAt ?? postNow;
        }
        delete s.pendingQueue[threadId];
        appendHistory(s, {
          threadId,
          title: entry.title,
          mode: plan.mode,
          strategy: plan.strategy,
          outcome: "aborted_max_retries",
          error: finishedTurn.error?.message || "quota error",
        });
        return s;
      });
      return "aborted";
    }

    const backoffSec = postEval.resetsAtSec
      ? Math.max(state.config.cooldownBufferSec, postEval.resetsAtSec + state.config.cooldownBufferSec - postNow)
      : Math.min(600, 60 * Math.pow(2, nextRetryCount - 1));

    updateState((s) => {
      const cur = s.pendingQueue[threadId] || entry;
      s.pendingQueue[threadId] = {
        ...cur,
        failedTurnId: finishedTurn.id || cur.failedTurnId,
        retryCount: nextRetryCount,
        earliestRetryAfterSec: postNow + backoffSec,
        lastError: finishedTurn.error?.message || cur.lastError,
      };
      return s;
    });
    return "quota_hit_again";
  }

  triggerDesktopWake(threadId) {
    if (process.env.LIMIT_CONTINUER_WAKE_CMD) {
      const child = spawn(process.env.LIMIT_CONTINUER_WAKE_CMD, [threadId], {
        detached: true,
        stdio: "ignore",
        env: process.env,
      });
      child.unref();
      return;
    }
    if (process.platform === "darwin") {
      const child = spawn("/usr/bin/open", ["-g", `codex://threads/wake/${threadId}`], {
        detached: true,
        stdio: "ignore",
        env: process.env,
      });
      child.unref();
    }
  }

  async resumeViaQueueWake({ entry, plan, preTurnId, state }) {
    const { threadId } = entry;
    let queuedId = null;

    try {
      const listRes = await this.client.request("thread/queue/list", { threadId, limit: 10 }, 5000);
      const existing = (listRes?.data || []).find(
        (q) => typeof q?.clientUserMessageId === "string" && q.clientUserMessageId.startsWith("limit-continuer-")
      );
      if (existing?.id) {
        queuedId = existing.id;
        log(`reusing existing queued submission ${queuedId} for thread ${threadId}`);
      }
    } catch {
      // proceed to queue/add
    }

    if (!queuedId) {
      const clientMsgId = `limit-continuer-${crypto.randomUUID()}`;
      const addRes = await this.client.request("thread/queue/add", {
        threadId,
        input: plan.desktopQueueInput || plan.input,
        clientUserMessageId: clientMsgId,
      });
      queuedId = addRes?.queuedSubmission?.id || null;
      log(`queued submission ${queuedId || "(unknown)"} for thread ${threadId}`);
    }

    this.triggerDesktopWake(threadId);

    const label = entry.title || threadId;
    sendNotification({
      title: "Codex Limit Continuer",
      subtitle: plan.mode === "goal" ? "已通过桌面端唤醒 /goal 任务" : "已通过桌面端唤醒继续会话",
      message: label.slice(0, 140),
      enabled: state.config.notificationsEnabled,
    });

    return await this.waitForQueuedTurnCompletion(
      threadId,
      queuedId,
      preTurnId,
      state.config.serialTurnWaitTimeoutSec
    );
  }

  async waitForQueuedTurnCompletion(threadId, queuedId, preTurnId, timeoutSec) {
    const startMs = Date.now();
    const overallDeadlineMs = startMs + timeoutSec * 1000;
    let retriedWake = false;
    let consumedAtMs = null;

    while (!this.shuttingDown && Date.now() < overallDeadlineMs) {
      await sleep(TURN_POLL_MS);
      if (!this.client || !this.client.connected) {
        throw new Error("app-server disconnected while waiting for queued turn");
      }

      let stillQueued = false;
      if (queuedId) {
        try {
          const qRes = await this.client.request("thread/queue/list", { threadId, limit: 10 }, 5000);
          stillQueued = (qRes?.data || []).some((q) => q?.id === queuedId);
        } catch {
          stillQueued = false;
        }
      }

      const elapsedMs = Date.now() - startMs;
      if (stillQueued) {
        if (!retriedWake && elapsedMs >= QUEUE_WAKE_RETRY_MS) {
          retriedWake = true;
          log(`queued submission ${queuedId} still pending; retrying codex://threads/wake/${threadId}`);
          this.triggerDesktopWake(threadId);
        } else if (elapsedMs >= QUEUE_WAKE_TIMEOUT_MS) {
          try {
            await this.client.request(
              "thread/queue/delete",
              { threadId, queuedSubmissionId: queuedId },
              5000
            );
          } catch {
            // ignore cleanup failure
          }
          throw new Error(`Desktop app did not consume queued wake message within ${QUEUE_WAKE_TIMEOUT_MS}ms`);
        }
        continue;
      }

      if (consumedAtMs == null) {
        consumedAtMs = Date.now();
      }

      try {
        const turnsRes = await this.client.request(
          "thread/turns/list",
          { threadId, limit: 1, sortDirection: "desc", itemsView: "summary" },
          5000
        );
        const latest = turnsRes?.data?.[0] || null;
        if (latest && latest.id && latest.id !== preTurnId && latest.status !== "inProgress") {
          return latest;
        }
      } catch {
        // ignore transient poll error
      }
    }

    log(`serial wait timeout (${timeoutSec}s) reached for desktop-woken thread ${threadId}; moving on`);
    return null;
  }

  waitForTurnCompletion(threadId, timeoutSec) {
    return new Promise((resolve) => {
      let settled = false;
      const done = (turn) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutTimer);
        clearInterval(pollTimer);
        this.turnWaiters.delete(threadId);
        resolve(turn);
      };

      this.turnWaiters.set(threadId, { resolve: done });

      const timeoutTimer = setTimeout(() => {
        log(`serial wait timeout (${timeoutSec}s) reached for thread ${threadId}; moving on`);
        done(null);
      }, timeoutSec * 1000);

      // Fallback poll in case notifications aren't streamed on stdio fallback
      let sawActive = false;
      let idleTicks = 0;
      const pollTimer = setInterval(async () => {
        if (settled || !this.client || !this.client.connected) return;
        try {
          const r = await this.client.request("thread/read", { threadId }, 5000);
          const statusType = r?.thread?.status?.type;
          if (statusType === "active") {
            sawActive = true;
            idleTicks = 0;
          } else if (statusType === "idle" && (sawActive || ++idleTicks >= 2)) {
            const turnsRes = await this.client.request(
              "thread/turns/list",
              { threadId, limit: 1, sortDirection: "desc", itemsView: "summary" },
              5000
            );
            done(turnsRes?.data?.[0] || null);
          }
        } catch {
          // ignore transient poll error
        }
      }, TURN_POLL_MS);
    });
  }
}

const daemon = new WatcherDaemon();
daemon.start().catch((err) => {
  log(`fatal daemon error: ${err.stack || err.message}`);
  releasePidOwnership();
  process.exit(1);
});
