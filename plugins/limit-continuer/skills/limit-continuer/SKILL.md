---
name: limit-continuer
description: Inspect, configure, or manage Codex Limit Continuer, which automatically resumes Codex chats and /goal runs after usage limits reset.
---

# Codex Limit Continuer

Use the `limit-continuer` MCP server tools whenever the user asks about automatic continuation after usage/rate limits reset:

- `limit_continuer_status`: Check whether the background watcher daemon is running, inspect the latest account rate-limit status (`ordinaryUsageAllowed`, `resetsAt`), list queued waiting threads (`/goal` and normal chats), and view recent auto-resume history.
- `limit_continuer_configure`: Update `continuePrompt`, `goalContinuePrompt`, `cooldownBufferSec`, `maxConsecutiveRetries`, `notificationsEnabled`, or toggle `paused`.
- `limit_continuer_manage_queue`: Wake the daemon immediately (`action: "wake"`), remove a specific thread from the auto-resume queue (`action: "remove"`, `threadId`), or clear all pending threads (`action: "clear"`).

Behavior summary:
1. Only sessions that hit usage/rate limits **after** the plugin was activated are queued; historical failures from before activation are ignored.
2. `/goal` threads in `usageLimited` status are resumed first (`thread/goal/set` back to `active` + continuation turn), followed by ordinary chat threads ordered by most recent update, **serially** one at a time.
3. For ordinary chat threads, if the failed turn made no progress (no assistant output and no tool calls), the original user message is re-sent verbatim; otherwise the configured continuation prompt is sent.
4. For faster hook-triggered wakeups in Codex CLI, remind the user to trust the plugin hooks once via `/hooks` if they haven't already.
