---
"@tedix/cli": patch
---

An update restart no longer fails a run that was waiting for an approval, or one that hits a network fault while the new runner is picking it up. Both stay resumable.
