---
"@tedix/cli": patch
---

When a runner's session store still fails after the turn retry, record an infrastructure failure instead of reporting that the agent gave up.
