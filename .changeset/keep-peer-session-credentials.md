---
"@tedix/cli": patch
---

When the gateway rejects the credential of an agent session that is no longer stored, the CLI now keeps the cached credentials of other sessions in the same workspace instead of deleting them all.
