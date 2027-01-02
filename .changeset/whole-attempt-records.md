---
"@tedix/cli": patch
---

A runner no longer fails a tedi's run when a lease renewal and a registration write the checkout record at once. A renewal still in flight also cannot move the end time back or reopen a closed checkout.
