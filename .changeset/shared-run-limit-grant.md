---
"@tedix/cli": patch
---

Work that reached the run limit it shares with its child Work now shows `run limit` as what it waits for. An owner can allow one more run with `tedix work attempt-grant <id> --input '{"reason":"<why>"}'`, without naming an Attempt.
