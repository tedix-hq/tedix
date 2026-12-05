---
"@tedix/cli": patch
---

Defer sign-in renewal during macOS dark wake or when the sign-in server is unreachable. A renewal that never connects leaves the refresh token usable and can retry without a new sign-in.
