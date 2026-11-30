---
"@tedix/cli": patch
---

Register a thread-host runner for each project with `lane serve --executor thread-host --project <UUID> --install`. The supervisor keeps both duties and runs them concurrently with separate dispatcher locks. `tedix supervise runners` shows the configured project for scoped duties.
