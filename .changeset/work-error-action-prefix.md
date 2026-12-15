---
"@tedix/cli": patch
---

When `tedix work relate`, `unrelate`, `parent`, `comment --edit` or `comment --delete` fails, the error now says which action failed and for which Work Item (`Could not relate <id>: <message>`), like the other Work commands.
