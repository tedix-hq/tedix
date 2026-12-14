---
"@tedix/cli": patch
---

When Tedix keeps a Work's assignment because the Work is held, has a live run or waits for a person, the runner stops asking to move it each time the available routes change. It tries again after an hour, then after three hours, or as soon as the Work changes.
