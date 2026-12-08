---
"@tedix/cli": patch
---

Clef can choose the executor and provider/model together using current quota and recent provider failures. Repeated fast failures temporarily pause providers without a usage reading, even when routing falls back to provider balance. A mid-run quota refusal asks for a new choice without spending a Work retry.
