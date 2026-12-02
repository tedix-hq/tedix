---
"@tedix/cli": patch
---

Accept a blocked runner result whose missing capability name contains punctuation such as slashes, brackets or long dashes. The runner folds those characters into spaces instead of rejecting the whole result, and explains how to name a capability that has no letters or digits.
