---
"@tedix/cli": patch
---

Runners no longer read every file of every kept checkout again each time one is cleaned up. They keep the sizes they measured, also across a restart, and measure everything anew at most once an hour.
