---
"@tedix/cli": patch
---

A busy multi-agent app no longer makes its runner lane skip one ready task after another. The runner keeps one sign-in to the app for all its runs, waits up to 60 s for the app's start-up answers, checks the app's CLI version every 15 minutes instead of every minute, and pauses the lane for 1 to 15 minutes when the app still does not answer.
