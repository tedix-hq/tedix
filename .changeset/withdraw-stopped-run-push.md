---
"@tedix/cli": patch
---

When the dispatcher stops a run whose Attempt lease expired, or finds its Attempt already ended, it now withdraws that run's push from the local push queue while the push still waits there. The withdrawn push prints why it left the queue. A push that already holds the queue or rides the running train is left to the push gate.
