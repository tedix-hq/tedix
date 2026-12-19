---
"@tedix/cli": patch
---

Removing Tedix from an agent now keeps the file permissions of the agent config files it rewrites, such as `hooks.json`, `opencode.jsonc` and Devin's `mcp_config.json`. A failed rewrite no longer leaves a temporary file behind.
