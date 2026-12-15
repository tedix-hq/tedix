---
"@tedix/cli": patch
---

`tedix work delegate` now rejects an unknown `--kind`, a non-UUID `--objective`, and `--objective` together with `--class` right away, with the same messages as `work create`, before it searches the board.
