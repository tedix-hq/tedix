---
"@tedix/cli": patch
---

When the thread host refuses to archive a finished runner thread, for example while a child task is still running, the runner now asks again in a later sweep, at most every ten minutes. Before, it left the thread in the list until the runner restarted.
