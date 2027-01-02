---
"@tedix/cli": patch
---

A Stop on a run that was paused for urgent work now ends it: the runner records it as cancelled without waiting for a free slot or for its hold to run out. Paused runs are also read again after being saved, so they can resume.
