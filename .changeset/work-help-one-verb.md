---
"@tedix/cli": patch
---

`tedix work <verb> --help` prints only that verb's usage, instead of all 228 lines of Work help. `tedix work --help` is now a short map of every verb, daily ones first. When a Work command is refused, the next step it names is that verb's help, or finding the right item when the ID does not exist.
