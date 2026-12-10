---
"@tedix/cli": patch
---

Lane runs no longer fail when an agent reports a long shell command as a tool name; such calls are recorded as `bash`.
