---
"@tedix/cli": patch
---

`tedix lane run` for Codex and Claude Code now always runs through the agent adapter; `--` may name only the executable, not a `codex exec` or `claude -p` command line.
