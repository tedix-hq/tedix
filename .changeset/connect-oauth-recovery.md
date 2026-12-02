---
"@tedix/cli": patch
---

When Connect rejects an access token, try one background refresh even if the token has not expired. If the refreshed credentials are still rejected, reconnect explicitly with `tedix login`.
