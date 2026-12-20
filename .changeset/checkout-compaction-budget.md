---
"@tedix/cli": patch
---

Runner retention counts each checkout it compacts once toward the per-pass item limit, so a monorepo with many generated directories no longer consumes most of the limit on its own.
