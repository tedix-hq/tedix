---
"@tedix/cli": patch
---

The dispatcher no longer treats an agent's finished answer as a provider limit when its summary mentions rate limits or quotas. Such a run no longer pauses the agent for a cooldown; real rate-limit and usage-limit errors still do.
