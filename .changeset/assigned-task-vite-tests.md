---
"@tedix/cli": patch
---

A tedi working on an assigned task can run focused Vite+ tests and the formatter without an approval card. They run on a copy of the task's files in a Docker container without network, credentials or files of the Mac, and changes to existing files come back. This needs Docker running on the Mac and a project whose main branch contains the container setup.
