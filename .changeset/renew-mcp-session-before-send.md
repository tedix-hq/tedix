---
"@tedix/cli": patch
---

Keep the CLI and background runners connected by refreshing stored MCP access tokens before requests, including when the process has been running long enough for its original token to expire.
