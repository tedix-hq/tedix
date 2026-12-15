---
"@tedix/cli": patch
---

`tedix supervise runners` now checks the runner process itself. A runner that was told to stop but is still finishing its Work shows as `stopping` with its pid instead of `stopped`. Supervisor log lines for a runner now include its key and pid.
