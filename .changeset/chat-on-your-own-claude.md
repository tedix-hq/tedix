---
"@tedix/cli": minor
---

A runner can now answer its owner's chat messages with Claude Code signed in on the same computer, for an organization that switched Tedix credits off. The runner offers this when `claude` is installed. Each message runs in print mode with no tools, and only on the owner's Claude subscription sign-in. API key settings are removed first, and the runner refuses to answer if Claude Code would bill an API key.
