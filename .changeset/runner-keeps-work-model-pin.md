---
"@tedix/cli": patch
---

The runner now runs a Work Item pinned to an executor and model (for example `opencode` on `key/aws-bedrock/us.amazon.nova-micro-v1:0`) on exactly that route. Its Work reads ask for full detail, so the pin is no longer dropped before routing and the Work is no longer sent to another model that admission refuses. When the pinned route cannot run on the machine, the runner leaves one plain comment on the Work and waits instead of retrying.
