---
"@tedix/cli": patch
---

Auto dispatch re-reads a Work item when its reassignment is refused because the executor changed, and retries once instead of holding routing. Work another pass already moved is no longer logged as refused.
