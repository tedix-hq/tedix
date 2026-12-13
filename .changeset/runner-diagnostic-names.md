---
"@tedix/cli": patch
---

Local runner diagnostics now use the Work run names. For example, `session-result-warning` carries `lane-result-warning` in `legacyEvent` on the same log line. Match either field when searching across CLI versions.
