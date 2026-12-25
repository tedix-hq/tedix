---
"@tedix/cli": patch
---

When a runner's first brief to a thread in your multi-agent app times out and the thread shows no run and no message, the runner sends the full brief again under the same Attempt. A thread that already shows a run or message never gets it twice.
