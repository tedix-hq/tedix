---
"@tedix/cli": patch
---

Dispatcher results can omit the CI run ID and workflow name from repository proof. The dispatcher looks up the run for the landed commit and verifies it before settlement.
