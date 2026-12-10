---
"@tedix/cli": patch
---

`tedix work` starts, renews and settles Attempts with `start_work_attempt`, `heartbeat_work_attempt` and `settle_work_attempt`, the same names agents see in the tool catalog. Older CLIs keep working: the gateway still answers the old `*_work_item_attempt` names.
