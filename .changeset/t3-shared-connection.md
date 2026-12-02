---
"@tedix/cli": patch
---

Thread-host runners keep one connection to the thread host and follow thread status as it is pushed, instead of starting a command for every read. A slow or briefly unreachable thread host no longer ends a run: the runner waits and retries, and only gives up after 10 minutes without an answer.
