---
"@tedix/cli": patch
---

The dispatcher retries slow Claude Code startup and timed-out or malformed Codex Doctor checks once with a longer deadline before marking the executor unavailable. Malformed Codex Doctor reports include the original output in the dispatcher log.
