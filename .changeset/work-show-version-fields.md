---
"@tedix/cli": patch
---

`tedix work show <id> --json` (and `work context`) now includes the Work Item's version, parent, executor, start date and deadline, so an agent can use the version for `--expected-work-item-version` without a second `work get` call.
