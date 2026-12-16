---
"@tedix/cli": patch
---

Runner dispatchers admit Work again. The CLI now calls Tedix tools by the merged namespace names the gateway lists (for example `tedis.get_runner_policy` instead of `dispatcher.get_runner_policy`, `organizations.get_org_usage` instead of `org.get_org_usage`), so runner policy, throughput, supervisor activity, hooks, usage and attention commands no longer fail with "Unknown namespace".
