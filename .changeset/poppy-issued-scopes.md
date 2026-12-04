---
"@tedix/cli": patch
---

Allow signed `tedix poppy call` requests to use an issuer access token from
`TEDIX_POPPY_ACCESS_TOKEN`. The receiving service checks the granted scope.
