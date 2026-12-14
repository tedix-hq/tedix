---
"@tedix/cli": patch
---

When Tedix refuses to move a Work to the runner's chosen tool because the Work is held, has a live run, waits for a person or otherwise cannot move, the runner does not ask to move it again until the Work changes (with a six-hour recheck). The refusal is logged once as `tool-choice-held`. Runner policies no longer accept the unused `explorationShare` and `clefMinConfidence` routing settings; saved policies drop them.
