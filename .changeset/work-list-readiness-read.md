---
"@tedix/cli": patch
---

Work commands load fewer unrelated commands at startup and compile each gateway schema once per call. With the updated API, `work list` reads accepted items and their readiness facts together while keeping the same counts and reasons. Readiness checks also transfer less attempt history.
