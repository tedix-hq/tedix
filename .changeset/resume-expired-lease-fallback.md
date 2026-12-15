---
"@tedix/cli": patch
---

A run resumed after a supervisor restart whose Attempt lease is already over when it is renewed now ends as a restart fallback, so the Work is admitted again, instead of failing with "Admission returned no live lease". A macOS dark-wake check whose power reads failed or timed out is no longer reported as a dark wake.
