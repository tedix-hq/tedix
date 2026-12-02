---
"@tedix/cli": patch
---

OpenCode and Cursor lanes now run over ACP (`opencode acp` and Cursor's `agent acp`) through the same adapter as Devin and Antigravity. Each lane keeps one agent process for its turns, answers permission requests by the route's permission mode, and after a runner restart never sends a delivered brief again. These lanes need an OpenCode or Cursor CLI that provides `acp`.
