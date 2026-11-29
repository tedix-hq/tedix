---
"@tedix/cli": patch
---

Recover from transient turn-end follow-up read failures without losing the completed result: when `appendAttemptSteps` fails after three tries at turn end, the dispatcher preserves the original admitted Attempt, its completed turn telemetry/result, and its worktree in a bounded `pendingTurnEnd` recovery state instead of immediately settling `failed`, and retries the turn-end read under the admitted Attempt fence on subsequent ticks so unread follow-ups and stop requests are honored once transport recovers.
