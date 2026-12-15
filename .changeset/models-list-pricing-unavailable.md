---
"@tedix/cli": patch
---

`tedix models list` now warns when prices and context sizes could not be loaded. In that case, `--json` returns `{ "models": [...], "pricingUnavailable": true }`. When prices and context sizes load, `--json` still returns the model array directly.
