---
"@tedix/cli": patch
---

`tedix lane serve` run check-ins no longer repeat the gateway's tool lookup every five minutes inside the check-in's own time limit. A busy machine could spend the whole limit on the lookup and log `heartbeat-failed` with "Native call deadline elapsed". A run now looks the check-in tool up once, and a first lookup gets its own allowance before the check-in is sent.
