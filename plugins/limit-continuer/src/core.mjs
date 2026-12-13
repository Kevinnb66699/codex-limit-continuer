export const DEFAULT_CONFIG = Object.freeze({
  continuePrompt: "额度已恢复，请从刚才因额度限制中断的地方继续完成未完成的任务。",
  goalContinuePrompt: "额度已恢复，请继续推进当前 Goal 目标，直到完成。",
  cooldownBufferSec: 15,
  pollIntervalSec: 30,
  sweepIntervalSec: 20,
  serialTurnWaitTimeoutSec: 600,
  maxConsecutiveRetries: 3,
  maxDesktopGoalTurns: 20,
  notificationsEnabled: true,
  paused: false,
});

const NON_RECOVERABLE_ERROR_CODES = new Set([
  "contextWindowExceeded",
  "sessionBudgetExceeded",
  "unauthorized",
  "badRequest",
  "cyberPolicy",
  "bioPolicy",
  "misalignmentPolicyViolation",
  "tooManyDenials",
  "sandboxError",
  "modelNotFound",
  "inferenceHookDenied",
  "threadRollbackFailed",
]);

const QUOTA_ERROR_CODES = new Set([
  "usageLimitExceeded",
  "rateLimitExceeded",
]);

const QUOTA_MESSAGE_PATTERN =
  /usage[ _-]?limit|rate[ _-]?limit|quota[ _-]?exceeded|too many requests|\bhttp 429\b|\bstatus 429\b|credits[ _-]?depleted|try again (?:in|at)|resets at/i;

const PROGRESS_ITEM_TYPES = new Set([
  "commandExecution",
  "functionCallOutput",
  "fileChange",
  "mcpToolCall",
  "dynamicToolCall",
  "collabAgentToolCall",
  "subAgentActivity",
  "webSearch",
  "imageGeneration",
]);

export function normalizeConfig(raw = {}) {
  const cfg = { ...DEFAULT_CONFIG };
  if (typeof raw.continuePrompt === "string" && raw.continuePrompt.trim()) {
    cfg.continuePrompt = raw.continuePrompt.trim();
  }
  if (typeof raw.goalContinuePrompt === "string" && raw.goalContinuePrompt.trim()) {
    cfg.goalContinuePrompt = raw.goalContinuePrompt.trim();
  }
  if (Number.isFinite(raw.cooldownBufferSec) && raw.cooldownBufferSec >= 0) {
    cfg.cooldownBufferSec = Math.floor(raw.cooldownBufferSec);
  }
  if (Number.isFinite(raw.pollIntervalSec) && raw.pollIntervalSec >= 1) {
    cfg.pollIntervalSec = Math.floor(raw.pollIntervalSec);
  }
  if (Number.isFinite(raw.sweepIntervalSec) && raw.sweepIntervalSec >= 1) {
    cfg.sweepIntervalSec = Math.floor(raw.sweepIntervalSec);
  }
  if (Number.isFinite(raw.serialTurnWaitTimeoutSec) && raw.serialTurnWaitTimeoutSec >= 5) {
    cfg.serialTurnWaitTimeoutSec = Math.floor(raw.serialTurnWaitTimeoutSec);
  }
  if (Number.isFinite(raw.maxConsecutiveRetries) && raw.maxConsecutiveRetries >= 1) {
    cfg.maxConsecutiveRetries = Math.floor(raw.maxConsecutiveRetries);
  }
  if (Number.isFinite(raw.maxDesktopGoalTurns) && raw.maxDesktopGoalTurns >= 1) {
    cfg.maxDesktopGoalTurns = Math.floor(raw.maxDesktopGoalTurns);
  }
  if (typeof raw.notificationsEnabled === "boolean") {
    cfg.notificationsEnabled = raw.notificationsEnabled;
  }
  if (typeof raw.paused === "boolean") {
    cfg.paused = raw.paused;
  }
  return cfg;
}

export function isActiveWriterError(err) {
  const msg = String(err?.message || err || "");
  return /already has a(?:n active| live local) writer/i.test(msg);
}

export function isQuotaOrRateLimitError(turnError) {
  if (!turnError || typeof turnError !== "object") return false;

  const info = turnError.codexErrorInfo;
  if (typeof info === "string") {
    if (NON_RECOVERABLE_ERROR_CODES.has(info)) return false;
    if (QUOTA_ERROR_CODES.has(info)) return true;
  } else if (info && typeof info === "object") {
    const keys = Object.keys(info);
    for (const k of keys) {
      if (NON_RECOVERABLE_ERROR_CODES.has(k)) return false;
      if (QUOTA_ERROR_CODES.has(k)) return true;
      const inner = info[k];
      if (inner && typeof inner === "object" && inner.httpStatusCode === 429) {
        return true;
      }
    }
  }

  const combined = `${turnError.message || ""} ${turnError.additionalDetails || ""}`.trim();
  if (!combined) return false;
  return QUOTA_MESSAGE_PATTERN.test(combined);
}

export function hasTurnMadeProgress(turn) {
  if (!turn || !Array.isArray(turn.items)) return false;
  for (const item of turn.items) {
    if (!item || typeof item !== "object") continue;
    if (item.type === "agentMessage" && typeof item.text === "string" && item.text.trim().length > 0) {
      return true;
    }
    if (PROGRESS_ITEM_TYPES.has(item.type)) {
      return true;
    }
  }
  return false;
}

export function extractOriginalUserInput(turn) {
  if (!turn || !Array.isArray(turn.items)) return null;
  for (let i = turn.items.length - 1; i >= 0; i--) {
    const item = turn.items[i];
    if (item && item.type === "userMessage" && Array.isArray(item.content) && item.content.length > 0) {
      return item.content;
    }
  }
  return null;
}

export function buildResumePlan({ goal, failedTurn, config }) {
  const cfg = normalizeConfig(config);
  if (goal && goal.status === "usageLimited") {
    const goalInput = [
      {
        type: "text",
        text: cfg.goalContinuePrompt,
        text_elements: [],
      },
    ];
    const desktopGoalText = goal.objective
      ? `${cfg.goalContinuePrompt}\n当前目标：${goal.objective}\n（若本轮已完成全部目标要求，请调用 update_goal 将状态设为 complete。）`
      : `${cfg.goalContinuePrompt}\n（若本轮已完成全部目标要求，请调用 update_goal 将状态设为 complete。）`;
    return {
      mode: "goal",
      strategy: "resume_goal",
      objective: goal.objective || "",
      input: goalInput,
      desktopQueueInput: [
        {
          type: "text",
          text: desktopGoalText,
          text_elements: [],
        },
      ],
    };
  }

  const originalInput = extractOriginalUserInput(failedTurn);
  if (failedTurn && !hasTurnMadeProgress(failedTurn) && originalInput) {
    return {
      mode: "chat",
      strategy: "retry_original",
      input: originalInput,
      desktopQueueInput: originalInput,
    };
  }

  const continueInput = [
    {
      type: "text",
      text: cfg.continuePrompt,
      text_elements: [],
    },
  ];
  return {
    mode: "chat",
    strategy: "continue_prompt",
    input: continueInput,
    desktopQueueInput: continueInput,
  };
}

function collectSnapshots(rateLimitsReadResult) {
  if (!rateLimitsReadResult || typeof rateLimitsReadResult !== "object") return [];
  const list = [];
  if (rateLimitsReadResult.rateLimits && typeof rateLimitsReadResult.rateLimits === "object") {
    list.push(rateLimitsReadResult.rateLimits);
  }
  if (rateLimitsReadResult.rateLimitsByLimitId && typeof rateLimitsReadResult.rateLimitsByLimitId === "object") {
    for (const snap of Object.values(rateLimitsReadResult.rateLimitsByLimitId)) {
      if (snap && typeof snap === "object") list.push(snap);
    }
  }
  return list;
}

export function evaluateRateLimitRecovery(
  rateLimitsReadResult,
  nowSec,
  earliestRetryAfterSec = 0,
  config = DEFAULT_CONFIG,
  knownResetsAtSec = 0
) {
  const cfg = normalizeConfig(config);
  const effectiveKnownReset =
    Number.isFinite(knownResetsAtSec) && knownResetsAtSec > nowSec ? knownResetsAtSec : null;

  if (!rateLimitsReadResult || typeof rateLimitsReadResult !== "object") {
    return {
      recovered: false,
      reason: "rate_limit_check_failed",
      resetsAtSec:
        effectiveKnownReset ??
        (Number.isFinite(earliestRetryAfterSec) && earliestRetryAfterSec > nowSec
          ? earliestRetryAfterSec
          : null),
      nextCheckAtSec: nowSec + cfg.pollIntervalSec,
    };
  }

  const ordinary = rateLimitsReadResult.ordinaryUsageAllowed;
  const snapshots = collectSnapshots(rateLimitsReadResult);

  let exhaustedBySnapshot = false;
  const futureResetCandidates = [];

  for (const snap of snapshots) {
    if (snap.spendControlReached === true) {
      exhaustedBySnapshot = true;
      if (Number.isFinite(snap.individualLimit?.resetsAt) && snap.individualLimit.resetsAt > nowSec) {
        futureResetCandidates.push(snap.individualLimit.resetsAt);
      }
    }
    if (snap.rateLimitReachedType != null) {
      exhaustedBySnapshot = true;
    }
    for (const win of [snap.primary, snap.secondary]) {
      if (!win || typeof win !== "object") continue;
      const winExhausted = Number.isFinite(win.usedPercent) && win.usedPercent >= 100;
      const resetsAt = Number.isFinite(win.resetsAt) ? win.resetsAt : null;
      if (winExhausted && (resetsAt == null || resetsAt > nowSec)) {
        exhaustedBySnapshot = true;
      }
      if ((winExhausted || ordinary === false || snap.rateLimitReachedType != null) && resetsAt != null && resetsAt > nowSec) {
        futureResetCandidates.push(resetsAt);
      }
    }
  }

  const minResetsAt = futureResetCandidates.length > 0 ? Math.min(...futureResetCandidates) : null;

  if (ordinary === false || exhaustedBySnapshot) {
    const nextCheckAtSec =
      minResetsAt != null
        ? Math.min(nowSec + cfg.pollIntervalSec, Math.max(nowSec + 5, minResetsAt + cfg.cooldownBufferSec))
        : nowSec + cfg.pollIntervalSec;
    return {
      recovered: false,
      reason: "quota_exhausted",
      resetsAtSec: minResetsAt ?? effectiveKnownReset,
      nextCheckAtSec,
    };
  }

  if (ordinary === true) {
    if (Number.isFinite(earliestRetryAfterSec) && nowSec < earliestRetryAfterSec) {
      return {
        recovered: false,
        reason: "cooldown_buffer",
        resetsAtSec: earliestRetryAfterSec,
        nextCheckAtSec: earliestRetryAfterSec,
      };
    }
    return {
      recovered: true,
      reason: "ordinary_usage_allowed",
      resetsAtSec: null,
      nextCheckAtSec: nowSec,
    };
  }

  // Fallback when ordinaryUsageAllowed is null/unavailable (e.g. pure API-key usage)
  const waitUntil = Math.max(
    Number.isFinite(earliestRetryAfterSec) ? earliestRetryAfterSec : 0,
    minResetsAt != null ? minResetsAt + cfg.cooldownBufferSec : 0,
    effectiveKnownReset != null ? effectiveKnownReset + cfg.cooldownBufferSec : 0
  );
  if (nowSec < waitUntil) {
    return {
      recovered: false,
      reason: "fallback_wait",
      resetsAtSec: waitUntil,
      nextCheckAtSec: Math.min(nowSec + cfg.pollIntervalSec, waitUntil),
    };
  }
  return {
    recovered: true,
    reason: "fallback_backoff_elapsed",
    resetsAtSec: null,
    nextCheckAtSec: nowSec,
  };
}

export function sortQueueEntries(entries) {
  return [...entries].sort((a, b) => {
    const aGoal = a.mode === "goal" ? 0 : 1;
    const bGoal = b.mode === "goal" ? 0 : 1;
    if (aGoal !== bGoal) return aGoal - bGoal;
    const aTime = Number.isFinite(a.threadUpdatedAtSec) ? a.threadUpdatedAtSec : a.detectedAtSec || 0;
    const bTime = Number.isFinite(b.threadUpdatedAtSec) ? b.threadUpdatedAtSec : b.detectedAtSec || 0;
    if (bTime !== aTime) return bTime - aTime;
    return String(a.threadId || "").localeCompare(String(b.threadId || ""));
  });
}
