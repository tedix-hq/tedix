---
"@tedix/cli": patch
---

Finished runs now hand on their dependency folders one after another. When
many finished at once they blocked each other, waited three minutes and then
deleted every file, which kept the computer busy.
