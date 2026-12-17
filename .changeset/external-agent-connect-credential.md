---
"@tedix/cli": patch
---

An external agent can call another Tedix MCP URL, such as Connect, with its own session: set `TEDIX_MCP_URL` and the CLI exchanges the session's credential for one bound to that URL, with the same identity, no added scopes and no longer lifetime.
