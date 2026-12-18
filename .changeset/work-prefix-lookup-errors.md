---
"@tedix/cli": patch
---

When the server fails to resolve a Work Item ID prefix, `tedix work` exits with code 2 and preserves the server's error reason in JSON output.
