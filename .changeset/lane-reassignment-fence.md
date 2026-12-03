---
"@tedix/cli": patch
---

A runner now stops before starting Work that another runner moved to a different tool during preparation, and leaves it for the newly assigned tool instead of recording a failure.
