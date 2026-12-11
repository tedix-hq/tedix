---
"@tedix/cli": patch
---

Dispatcher polls share bounded Work readiness and Attempt reads across candidates. Work detail reads used during admission fetch only the fields needed for the decision.
