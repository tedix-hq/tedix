---
"@tedix/cli": patch
---

`work list`, `show`, `context`, and `readiness` start connecting to the selected gateway while the CLI loads the command. Parallel reads share one gateway discovery request on a cold start. Readiness skips classifying old failures when none can still delay a retry.
