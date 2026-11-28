---
"@tedix/cli": patch
---

Defer `not_before` Work Items before worktree or agent session preparation, avoid re-selecting the same item within a paginated sweep, and stop counting canonical `not_before` deferrals as runner admission errors in dispatcher health.
