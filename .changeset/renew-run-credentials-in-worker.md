---
"@tedix/cli": patch
---

Renew run credentials in the lease worker so a busy dispatcher can still receive a fresh credential. Runs that wake together can exchange in a burst while staying within the same per-minute allowance.
