---
"@tedix/cli": patch
---

`tedix inspect` now shows the child runs, child evidence and child traces of a
large run. It used to leave them out without saying so. When something cannot
be read, it says which part and why. With `--json`, `run`, `traceBundles`,
`convergedTrace`, `childEvidence` and `tediTraceBundles` now hold the result
itself instead of wrapping it in `result`. The same applies to `tedix traces`
and `tedix child-evidence`.
