---
"@tedix/cli": patch
---

Never treat an unfinished OpenCode 1 turn as safe to retry. The stall check now requires every answer in the turn to be marked complete, with each step closed, before it stops and retries a stalled OpenCode task.
