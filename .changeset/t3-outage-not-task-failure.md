---
"@tedix/cli": patch
---

When the multi-agent app stops responding and every task running in it goes silent, the runner now waits for it and gives it no new task. A task stopped because of this no longer counts towards its failure limit. One silent task while others make progress counts as before.
