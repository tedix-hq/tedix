---
"@tedix/cli": patch
---

Finished runs keep handing their installed dependencies to the next run when the space for them is full of older copies. Before, each finished checkout was then deleted file by file, which slowed the whole Mac down.
