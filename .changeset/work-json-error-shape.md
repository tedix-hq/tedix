---
"@tedix/cli": patch
---

`tedix work --json` prints every failure the same way: a bad flag or a server rejection both give one object on stdout with `error.message` and `reason`. The exit codes (1 for a bad command line, 2 for a server or board error) are listed in `tedix work --help`.
