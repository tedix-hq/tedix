---
"@tedix/cli": patch
---

On macOS the supervisor starts runners at utility priority, which their type-checks, test runs and other child processes inherit, so a busy Mac keeps its system processes responsive.
