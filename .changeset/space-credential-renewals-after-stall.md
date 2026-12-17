---
"@tedix/cli": patch
---

Lane credential renewals stay at least one slot apart even after the runner pauses. Before, renewals that came due together while the runner was busy or the Mac slept all went out in the same second, used up the agent's per-minute limit, and the rest were refused.
