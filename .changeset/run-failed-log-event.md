---
"@tedix/cli": patch
---

`lane serve` now writes a `run-failed` event to the dispatcher log before a failed run's `settled` event, naming the failure category, step and the settlement note, so the cause of a fast failure is visible in the log and not only on the Work.
