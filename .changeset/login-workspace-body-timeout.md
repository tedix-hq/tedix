---
"@tedix/cli": patch
---

`tedix login` no longer hangs when the organization lookup sends headers and then stalls: the per-attempt timeout now covers the response body and the lookup is retried. A non-JSON response now reports an invalid workspace record instead of a raw parse error.
