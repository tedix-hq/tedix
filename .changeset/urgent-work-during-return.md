---
"@tedix/cli": patch
---

Interrupted runs now come back when their step is due, not only when a pass
reaches them. Urgent Work takes turns with them, and the 30 second step drops
to 20 or 10 seconds while available memory is at least twice or three times
the runner's floor.
