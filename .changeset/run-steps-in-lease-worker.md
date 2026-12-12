---
"@tedix/cli": patch
---

`tedix lane serve` now sends each run's step log and repository inspection answers from its lease worker process instead of the dispatcher process. A dispatcher with many runs no longer misses the gateway's answer and logs `run-steps-failed` with "Native call deadline elapsed".
