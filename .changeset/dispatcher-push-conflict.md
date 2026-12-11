---
"@tedix/cli": patch
---

The dispatcher can ask the same agent session to resolve a push conflict and push again up to twice in one Attempt. A remaining push conflict is logged separately and does not count toward the Work Item's task failure limit.
