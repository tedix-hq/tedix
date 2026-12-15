---
"@tedix/cli": patch
---

Keep the Attempt open while its push ticket is waiting to land. When the queue finishes, the dispatcher checks `origin/main` for the commit or reports the ticket's refusal instead of treating a stopped push client as an agent failure.
