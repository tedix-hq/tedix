---
"@tedix/cli": patch
---

Retry an expired independent Check when its old T3 session has started another turn. The retry gets its own checkout, and the runner leaves the later turn, its processes and its files alone until that session is idle. If the old checkout may hold work, the parent task gets one comment that says what is blocking the retry and how to clear it.
