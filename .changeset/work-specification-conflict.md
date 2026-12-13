---
"@tedix/cli": patch
---

Work specification conflicts now report the current version and recorded changes. CLI and MCP guidance tell agents to re-read once and retry at most once with the current version and updated intent; the CLI supports `--expected-work-item-version` for `work edit`.
