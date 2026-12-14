---
"@tedix/cli": patch
---

A Mac that serves machine tools now answers two more read-only tools: `read_health` reports load, free memory, swap and free disk, and `read_deployed_commits` compares the api, mcp and os deployed commits with main. `read_runner_state` counts runs routed, admitted, settled and failed over the last 30 minutes (or the minutes asked for) and names each failure's reason.
