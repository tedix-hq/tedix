---
"@tedix/cli": patch
---

Local runner diagnostics now use the Work run names, such as `session-result-warning` instead of `lane-result-warning` and `placement-config-reloaded` instead of `routing-config-reloaded`. Each line has only the new `event` name; older log files keep the previous names.
