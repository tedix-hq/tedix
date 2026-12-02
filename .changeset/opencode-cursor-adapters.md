---
"@tedix/cli": patch
---

Run OpenCode and Cursor lanes through the shared agent adapter. Their turns now reattach after a runner restart, an urgent follow-up can stop a running OpenCode or Cursor turn, and `tedix lane run --executor opencode|cursor` accepts only an executable after `--`.
