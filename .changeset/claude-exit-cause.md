---
"@tedix/cli": patch
---

When a Claude Code run ends without a result, the runner log now names the cause: the exit code or signal, the last line Claude wrote to stderr, and whether it ran out of memory, ran out of context, or crashed. A Claude Code run that was stopped when the runner restarted now continues in the same session instead of failing and starting the Work again.
