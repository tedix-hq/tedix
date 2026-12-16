---
"@tedix/cli": patch
---

`tedix tedi <slug> export` and `import` no longer hang when Tedix stops answering. Each snapshot page and import upload now stops after two minutes with a message naming the section, so you can retry.
