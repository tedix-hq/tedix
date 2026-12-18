---
"@tedix/cli": patch
---

Desktop runner restarts now use the CLI's process identity check. `tedix host-agent runners restart <key> --require-running` reports an error when the recorded process cannot be verified as a running runner.
