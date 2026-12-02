---
"@tedix/cli": patch
---

Accept a blocked runner result whose missing capability name contains punctuation such as slashes, brackets or long dashes. The runner folds those characters into spaces instead of rejecting the whole result, and explains how to name a capability that has no letters or digits. The original wording is kept in the blocker's note and shown in the waiting message, and a name with no letters or digits is recorded as "unnamed capability" instead of failing the run.
