---
"@tedix/cli": patch
---

Retry a request to the T3 server once when its local store fails with "Failed to execute statement" under load, instead of ending the run. A send first checks that the brief was not already delivered, and the error now keeps and logs the detail the T3 server reported.
