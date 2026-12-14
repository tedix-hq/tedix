---
"@tedix/cli": patch
---

Run setup no longer fails when refreshing the shared source times out: if origin/main was fetched in the last 15 minutes, the dispatcher prepares the run from it and logs why. Once the fetch succeeds, a slow or failed update of the shared checkout's own files is logged instead of failing the setup. Checkout logs also show how long each fetch took.
