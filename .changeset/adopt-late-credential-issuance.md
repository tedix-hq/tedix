---
"@tedix/cli": patch
---

Keep runner heartbeats and progress updates working when a credential exchange is slow: a call that waits for the same session's exchange now uses the credential that exchange delivers, even if it arrives after the first caller gave up.
