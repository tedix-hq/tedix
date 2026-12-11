---
"@tedix/cli": patch
---

Claude Code runs now report the model that actually answered. The runner skips Claude Code's own `<synthetic>` transcript entries (for example after an API error or interrupt) when it reads the model and token usage.
