---
"@tedix/cli": patch
---

Recover `tedix agent start` when a parked owner approval was already consumed: drop the dead request and park a fresh decision, and let a repeated aih_m2m enrollment rotate the once-only credential onto the same principal.
