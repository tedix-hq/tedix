---
"@tedix/cli": patch
---

End an OpenCode lane that stays alive only to wait on background tasks: a finished turn's step_finish followed by background_wait and no further events for five minutes now ends the run and settles the Attempt from the captured result like a normal exit.
