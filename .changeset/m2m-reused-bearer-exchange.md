---
"@tedix/cli": patch
---

Accept a reused `aih_m2m` binding bearer in the session exchange: Descope returns the same still-valid token to every holder of one client, so concurrent runners sharing a principal no longer collide on the single-use assertion fence. A consumed workload assertion now reports a named `workload_assertion_consumed` rejection instead of an unclassified 409.
