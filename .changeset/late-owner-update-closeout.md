---
"@tedix/cli": patch
---

The dispatcher no longer retries closeout forever when an owner comment arrives after the agent finished. It answers the comment once as that run, saying the agent did not read or act on it, and settles the run; if closeout is still refused, the run settles failed with the reason.
