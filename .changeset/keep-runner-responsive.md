---
"@tedix/cli": patch
---

Runners no longer freeze for minutes on a Mac with thousands of old runs. They read run records in small steps in the background instead of all at once.
