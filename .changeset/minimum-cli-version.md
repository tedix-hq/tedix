---
"@tedix/cli": patch
---

The oldest supported CLI is 0.45.0; older versions must update. If the CLI reports that `external-agents.json` needs a version 2 store, stop the machine's runners, run `tedix update 0.45.449 --force`, `tedix agent migrate-store` and then `tedix update`. Version 0.45.449 is the last one that can move older profiles.
