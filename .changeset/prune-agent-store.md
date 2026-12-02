---
"@tedix/cli": patch
---

The local agent store stays small. Sessions nobody opened or renewed for 12 hours are removed, along with their cached credentials. Renewing a credential no longer rewrites the shared store, so credential exchanges don't wait behind other runners' writes. To reopen a removed session, run `tedix agent start` with the same Agent-Session key.
