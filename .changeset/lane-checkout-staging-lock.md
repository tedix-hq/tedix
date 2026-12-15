---
"@tedix/cli": patch
---

Preparing a run checkout no longer fails with "is not a working tree" when cleanup runs at the same moment. A checkout still being prepared is locked with its process id and cleanup leaves it alone, and the runner prepares a fresh checkout if Git still loses the registration.
