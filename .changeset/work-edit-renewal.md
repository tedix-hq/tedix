---
"@tedix/cli": patch
---

Owners and admins can restart accepted Work that is stuck on an elapsed task deadline or a lapsed purpose window: `tedix work edit <id> --task-deadline 7d` and `tedix work edit <id> --renew-purpose [--expires 14d]`. Runners now stop retrying such Work, hold it with a plain reason and ask the owner once; the renewal makes it ready again.
