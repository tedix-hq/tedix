---
"@tedix/cli": patch
---

The dispatcher no longer fails a run whose final `TEDIX_LANE_RESULT` line leaves out `workItemId`, `workVersion` or `outcomeText`. It fills them from the Work it admitted, logs a `lane-result-warning` naming the missing fields, and settles the result. A result that names a different Work Item is still refused.
