---
"@tedix/cli": patch
---

A runner supervisor started by the Tedix app now restarts onto a newly installed CLI. Before, it kept running the old version until the app restarted, so Computers missed newer reports such as which tool runs each agent-host task. Its runners keep running while the app starts it again. Finished Checks also no longer stay counted as finishing tasks, which showed as "Tool not reported for these tasks". Tasks a runner stopped preparing before it restarted no longer count either.
