---
"@tedix/cli": patch
---

When a Work write conflicts with a newer version, `nextCommands` lists only runnable `tedix` commands. The retry advice moves to its own `hint` field in the `--json` error and prints as `Hint:` in the normal output.
