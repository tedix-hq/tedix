---
"@tedix/cli": patch
---

`tedix decide` now prints a plain `field: message` line when the decision input is missing a field or has a bad value, and says "Decision JSON is not valid JSON" for malformed JSON, instead of raw schema JSON.
