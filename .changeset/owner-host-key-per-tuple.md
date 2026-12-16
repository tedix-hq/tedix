---
"@tedix/cli": patch
---

Resuming a chat after a harness upgrade or a model switch opens a new Agent-Session for that chat instead of failing with a conflict. The session key now carries a short hash of the harness version and model, and an unchanged tuple still reopens the same session.
