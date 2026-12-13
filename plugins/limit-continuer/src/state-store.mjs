import fs from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { DEFAULT_CONFIG, normalizeConfig } from "./core.mjs";
import { getPaths } from "./paths.mjs";

const LOCK_STALE_MS = 5000;
const LOCK_WAIT_TIMEOUT_MS = 2500;
const MAX_IGNORED_TURNS = 500;
const MAX_HISTORY = 50;

export function ensureStateDir() {
  const { stateDir } = getPaths();
  fs.mkdirSync(stateDir, { recursive: true });
  return stateDir;
}

export function createInitialState(nowSec = Math.floor(Date.now() / 1000)) {
  return {
    version: 1,
    activatedAtSec: nowSec,
    baselineInitialized: false,
    ignoredTurnIds: [],
    ignoredGoalMarkers: {},
    trackedThreads: {},
    pendingQueue: {},
    history: [],
    lastRateLimitCheck: null,
    config: { ...DEFAULT_CONFIG },
  };
}

function normalizeState(raw) {
  const nowSec = Math.floor(Date.now() / 1000);
  if (!raw || typeof raw !== "object") {
    return createInitialState(nowSec);
  }
  return {
    version: 1,
    activatedAtSec: Number.isFinite(raw.activatedAtSec) ? raw.activatedAtSec : nowSec,
    baselineInitialized: Boolean(raw.baselineInitialized),
    ignoredTurnIds: Array.isArray(raw.ignoredTurnIds) ? raw.ignoredTurnIds.slice(-MAX_IGNORED_TURNS) : [],
    ignoredGoalMarkers: raw.ignoredGoalMarkers && typeof raw.ignoredGoalMarkers === "object" ? raw.ignoredGoalMarkers : {},
    trackedThreads: raw.trackedThreads && typeof raw.trackedThreads === "object" ? raw.trackedThreads : {},
    pendingQueue: raw.pendingQueue && typeof raw.pendingQueue === "object" ? raw.pendingQueue : {},
    history: Array.isArray(raw.history) ? raw.history.slice(-MAX_HISTORY) : [],
    lastRateLimitCheck: raw.lastRateLimitCheck && typeof raw.lastRateLimitCheck === "object" ? raw.lastRateLimitCheck : null,
    config: normalizeConfig(raw.config),
  };
}

function readStateUnlocked(stateFile) {
  if (!fs.existsSync(stateFile)) {
    return createInitialState();
  }
  try {
    const text = fs.readFileSync(stateFile, "utf8");
    return normalizeState(JSON.parse(text));
  } catch {
    return createInitialState();
  }
}

function writeStateAtomic(stateFile, state) {
  const normalized = normalizeState(state);
  const tmpFile = `${stateFile}.${process.pid}.${crypto.randomBytes(4).toString("hex")}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(normalized, null, 2) + "\n", "utf8");
  fs.renameSync(tmpFile, stateFile);
  return normalized;
}

function sleepSync(ms) {
  const buf = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(buf, 0, 0, ms);
}

function acquireLock(lockFile) {
  const deadline = Date.now() + LOCK_WAIT_TIMEOUT_MS;
  while (true) {
    try {
      const fd = fs.openSync(lockFile, "wx");
      fs.writeFileSync(fd, `${process.pid}:${Date.now()}\n`);
      fs.closeSync(fd);
      return true;
    } catch (err) {
      if (err && err.code !== "EEXIST") {
        throw err;
      }
      try {
        const stat = fs.statSync(lockFile);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          fs.unlinkSync(lockFile);
          continue;
        }
      } catch {
        continue;
      }
      if (Date.now() >= deadline) {
        return false;
      }
      sleepSync(20);
    }
  }
}

function releaseLock(lockFile) {
  try {
    fs.unlinkSync(lockFile);
  } catch {
    // ignore
  }
}

export function loadState() {
  ensureStateDir();
  const { stateFile } = getPaths();
  return readStateUnlocked(stateFile);
}

export function updateState(mutator) {
  ensureStateDir();
  const { stateFile, lockFile } = getPaths();
  const locked = acquireLock(lockFile);
  try {
    const current = readStateUnlocked(stateFile);
    const next = mutator(current) || current;
    return writeStateAtomic(stateFile, next);
  } finally {
    if (locked) {
      releaseLock(lockFile);
    }
  }
}

export function appendHistory(state, entry) {
  if (!Array.isArray(state.history)) state.history = [];
  state.history.push({
    ...entry,
    atSec: entry.atSec || Math.floor(Date.now() / 1000),
  });
  if (state.history.length > MAX_HISTORY) {
    state.history = state.history.slice(-MAX_HISTORY);
  }
}

export function addIgnoredTurnId(state, turnId) {
  if (!turnId) return;
  if (!Array.isArray(state.ignoredTurnIds)) state.ignoredTurnIds = [];
  if (!state.ignoredTurnIds.includes(turnId)) {
    state.ignoredTurnIds.push(turnId);
    if (state.ignoredTurnIds.length > MAX_IGNORED_TURNS) {
      state.ignoredTurnIds = state.ignoredTurnIds.slice(-MAX_IGNORED_TURNS);
    }
  }
}
