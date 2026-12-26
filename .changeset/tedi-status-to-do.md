---
"@tedix/cli": minor
---

`tedix tedi <name> status` lists only the setup items that still need something, grouped by what to do, instead of every tool the tedi can use. For a tedi with 1,500 tools that is about 20 lines in a few seconds instead of 1,500 lines in 35. `--json` returns those items as `setupNotReady` with the full count in `setupTotal`, in place of `setup`.
