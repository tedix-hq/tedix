---
"@tedix/cli": patch
---

The dispatcher retries a timed-out step post within its original deadline and keeps unsent steps queued when it resumes a completed turn after a slow gateway response.
