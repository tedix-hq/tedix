---
"@tedix/cli": patch
---

`tedix work settle` reports invalid flags before looking up a short Work ID. The `complete` field in `--input` must be `true` or `false`.
