---
"@tedix/cli": patch
---

The runner no longer treats an idle helper process, such as a Bun-based MCP server that wakes up briefly each second, as a sign that a silent agent turn is still working. Helpers now count as busy only when one has just started or together they use at least 1% of a CPU core over 10 seconds.
