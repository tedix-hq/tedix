---
"@tedix/cli": patch
---

Retry Work after provider and runner failures without spending its task retry allowance. A provider refusal releases the Attempt so the runner can pick an eligible route again.
