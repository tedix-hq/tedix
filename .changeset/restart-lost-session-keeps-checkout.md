---
"@tedix/cli": patch
---

When a runner restarts and a run's agent session can no longer be resumed, the run no longer starts over from scratch. If its checkout is still there, the Attempt ends as interrupted with a short summary of its commits and changed files, and the next Attempt starts a new session in that same checkout and continues from that work. A clean retry happens only when the checkout is gone.
