---
"@tedix/cli": patch
---

`tedix work run` reports a lost or refused Attempt lease as a structured error. With `--json` it prints one JSON line with a `lease_lost` reason and next commands (`tedix work context <id>`, `tedix work start <id>`).
