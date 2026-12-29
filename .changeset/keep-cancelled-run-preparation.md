---
"@tedix/cli": patch
---

Keep a checkout briefly when the runner stops before admission so a retry can reuse it. The runner can still reclaim the space under disk pressure.
