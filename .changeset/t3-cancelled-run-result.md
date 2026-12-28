---
"@tedix/cli": patch
---

The runner can settle Work from a result declared by a later T3 run on the same thread after the original run was cancelled. A cancellation without a later result still fails.
