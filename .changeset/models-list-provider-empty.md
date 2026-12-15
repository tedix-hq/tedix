---
"@tedix/cli": patch
---

`tedix models list --provider <id>` now says "No chat models from <id> are offered." when that provider has no models, instead of suggesting the organization offers none. The Context column shows sizes such as 200K instead of raw token counts.
