---
"@tedix/cli": patch
---

The runner deletes ended runs' T3 threads three days after archiving them, and their OpenCode sessions a day after they end, when no run is live, so the session stores of the T3 host and OpenCode stop growing. A turn that ends with "Failed to execute statement" is retried once.
