---
"@tedix/cli": patch
---

`tedix work list` adds a WAITING column and a `waiting` field in `--json` that name what each not-ready Work Item waits for: a capability, a person's answer, a start date, a Check, a failure limit or a dependency id.
