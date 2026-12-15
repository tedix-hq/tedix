---
"@tedix/cli": patch
---

The runner now logs one `credential-exchange-late` line when a credential exchange finishes after its first caller timed out, with the session, how long the exchange took, and whether its credential was adopted or the exchange failed.
