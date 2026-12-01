---
"@tedix/cli": patch
---

Runner logs now check dependencies before reporting a routed item and report an unchanged route only once per Work revision and selection. Blocked items keep their logged reason and start automatically when their dependency clears. Preflight refusals during preparation also log their reason.
