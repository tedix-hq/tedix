---
"@tedix/cli": patch
---

Runners renew their Tedix credentials far less often and no longer stall for minutes when many runs share one agent identity. A credential is kept for the lifetime the server issued instead of about four minutes, credential exchanges wait their turn in arrival order, and a caller whose turn would come too late gives up at once instead of holding a place in the queue. Each timed-out exchange now logs how long it waited for the session lock, the identity token, its queue turn and the request.
