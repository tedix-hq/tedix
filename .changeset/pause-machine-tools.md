---
"@tedix/cli": patch
---

Machine tools can be paused on a computer: while `~/.tedix/machine-tools/paused.json` exists, the Mac runs no new machine tool call and each call fails at once with a message saying the owner paused it. The Tedix app's **Pause remote requests** control creates and removes this file. Each entry in `~/.tedix/machine-tools/audit.jsonl` now also says who asked for the call, a tedi or a member.
