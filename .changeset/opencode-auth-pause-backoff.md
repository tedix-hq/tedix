---
"@tedix/cli": patch
---

Bound relaunches of an unchanged OpenCode provider sign-in failure: the pause now keeps its own backoff kind across thread preparation so each identical rejection doubles the wait (capped at one hour) instead of resetting to one minute, and the chain clears when a later run recovers or fails differently. OpenCode errors reporting a revoked refresh token (`invalid_grant`/`invalid_rapt`/reauthentication) are also recognized as provider-auth pauses. Other providers, transient failures and automatic resume after sign-in is restored are unchanged.
