---
"@tedix/cli": patch
---

A runner that resumes Work after an exact-call approval is now told that the approved call already ran once, and how to read its result. Before, the resumed run could not see the result and sent the same check again in new words, which asked for a new approval each time.
