---
"@tedix/cli": minor
---

`tedix memory export --workspace <id> -o <file>` and `tedix memory export --tedi <id-or-slug> -o <file>` save a workspace's or a tedi's memory to a file. Each line is one memory revision with its content hash, so you can keep a copy or move it to another place. It needs workspace admin access, or access to edit the tedi.
