---
"@tedix/cli": patch
---

`lane serve` now settles a finished run on a busy lane instead of letting its Attempt expire. Before, when a run's settlement had to wait (for example because a credential exchange timed out), the retry ran only on a pass with no other Work being prepared. A lane that kept preparing Work never retried it, and the Attempt's lease lapsed after the settlement failure, so the finished Work was sent to another run. Now the retry runs on every pass, and the runner keeps renewing the lease until the settlement is written.
