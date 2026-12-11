---
"@tedix/cli": patch
---

Each dispatcher logs a skip at most once an hour for the same Work revision. Dispatchers remember skips that depend only on the revision and avoid looking for an owner's permission when the Work has no person assigned as owner.
