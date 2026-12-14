---
"@tedix/cli": patch
---

Runners start an independent Check again after someone allows it one more run. Before, such a Check was skipped as "Work has no ready coordinator selection" and its Work kept waiting past the Check's due time.
