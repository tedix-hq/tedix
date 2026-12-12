---
"@tedix/cli": patch
---

The supervisor now checks hourly and installs only the latest stable CLI release, skipping intermediate releases even across restarts. Run `tedix update` for an urgent update between checks.
