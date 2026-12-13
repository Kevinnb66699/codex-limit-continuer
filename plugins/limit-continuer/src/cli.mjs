#!/usr/bin/env node
import { sortQueueEntries } from "./core.mjs";
import { getPaths } from "./paths.mjs";
import { loadState, updateState } from "./state-store.mjs";
import {
  ensureWatcherDaemon,
  getDaemonStatus,
  stopWatcherDaemon,
  wakeWatcherDaemon,
} from "./daemon-control.mjs";

const args = process.argv.slice(2);
const cmd = args[0] || "status";
const asJson = args.includes("--json");

function print(obj, humanLines) {
  if (asJson) {
    process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  } else {
    process.stdout.write(humanLines.join("\n") + "\n");
  }
}

switch (cmd) {
  case "status": {
    const daemon = getDaemonStatus();
    const state = loadState();
    const paths = getPaths();
    const queue = sortQueueEntries(Object.values(state.pendingQueue));
    const payload = {
      daemon,
      paths,
      activatedAtSec: state.activatedAtSec,
      baselineInitialized: state.baselineInitialized,
      lastRateLimitCheck: state.lastRateLimitCheck,
      config: state.config,
      pendingQueue: queue,
      recentHistory: state.history.slice(-10),
    };
    const lines = [
      `Daemon: ${daemon.running ? `running (pid=${daemon.pid})` : "stopped"}`,
      `Baseline initialized: ${state.baselineInitialized}`,
      `Paused: ${state.config.paused}`,
      `State file: ${paths.stateFile}`,
      `Log file: ${paths.logFile}`,
      `Pending threads (${queue.length}):`,
      ...(queue.length
        ? queue.map(
            (q, idx) =>
              `  ${idx + 1}. [${q.mode}] ${q.threadId} (${q.strategy}) - ${q.title}`
          )
        : ["  (none)"]),
    ];
    print(payload, lines);
    break;
  }

  case "start": {
    const res = ensureWatcherDaemon();
    print(res, [`Watcher daemon ${res.started ? "started" : "already running"} (pid=${res.pid})`]);
    break;
  }

  case "stop": {
    const res = stopWatcherDaemon();
    print(res, [res.stopped ? `Watcher daemon stopped (pid=${res.pid})` : `Watcher daemon not running (${res.reason})`]);
    break;
  }

  case "restart": {
    stopWatcherDaemon();
    const res = ensureWatcherDaemon();
    print(res, [`Watcher daemon restarted (pid=${res.pid})`]);
    break;
  }

  case "wake": {
    const daemon = ensureWatcherDaemon();
    const signaled = wakeWatcherDaemon();
    print({ daemon, signaled }, [`Wakeup signal sent=${signaled} (pid=${daemon.pid})`]);
    break;
  }

  case "clear": {
    let clearedCount = 0;
    updateState((s) => {
      clearedCount = Object.keys(s.pendingQueue).length;
      s.pendingQueue = {};
      return s;
    });
    print({ clearedCount }, [`Cleared ${clearedCount} pending thread(s)`]);
    break;
  }

  default: {
    process.stderr.write("Usage: cli.mjs <status|start|stop|restart|wake|clear> [--json]\n");
    process.exit(1);
  }
}
