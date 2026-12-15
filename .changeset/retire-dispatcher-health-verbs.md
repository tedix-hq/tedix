---
"@tedix/cli": patch
---

`tedix work dispatcher-health-list` and `tedix work dispatcher-health-record` are removed. Use `tedix work runner-health-list` and `tedix work runner-health-record`. The supervisor now calls `runner-health-record`; restart it after upgrading.
