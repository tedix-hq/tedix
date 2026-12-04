---
"@tedix/cli": patch
---

Keep thread-host runner Attempts alive while the host is still recording a newly sent run, instead of rejecting the run as superseded. A later run on the same thread still stops the Attempt.
