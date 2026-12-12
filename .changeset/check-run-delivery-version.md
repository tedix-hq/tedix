---
"@tedix/cli": patch
---

Check runs use the runner's delivery version when a valid verdict omits it or lists the same full commit SHAs in a different format. Versions that identify a different delivery still fail validation.
