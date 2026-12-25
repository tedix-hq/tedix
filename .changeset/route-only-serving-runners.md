---
"@tedix/cli": patch
---

Runners no longer route Work to an executor that no runner serves. Work waiting on such an executor moves to a serving one after 10 minutes, unless it sets `metadata.onlyExecutor`, and carries a comment with the reason.
