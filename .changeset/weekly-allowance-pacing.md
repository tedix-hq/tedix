---
"@tedix/cli": minor
---

Pace Codex and Claude weekly allowances across the week: routing skips an agent that has used more than its paced share, logs why, and keeps a reserve set per executor or thread host provider with `paceReservePercent` (45% by default for Codex, Claude Code and `claudeAgent`). An agent that is on pace is no longer cut off by the flat `nearLimitPercent`, pacing stays on through the final day of the week, and `lane serve` reports each thread host provider's pace so Agents & models shows whether it is on track or ahead.
