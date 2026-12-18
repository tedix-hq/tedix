---
"@tedix/cli": patch
---

Make `tedix channel` fall back to polling after five consecutive stream failures without receiving a frame.
