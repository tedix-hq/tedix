---
"@tedix/cli": patch
---

When an agent ends its turn without a result while a background command it started is still running, the runner continues the same session once and asks it to wait for that command and finish, instead of settling the run as given up. Run instructions also tell agents to keep checks and pushes in the foreground.
