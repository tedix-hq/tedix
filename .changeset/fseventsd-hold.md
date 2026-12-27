---
"@tedix/cli": patch
---

On a Mac, the `fseventsd` memory alert now repeats each time the memory doubles and says how to restart the service. Once the service takes an eighth of the Mac's memory, new runs are held until you restart it.

Runners also keep installed dependencies for the next run while at least 50 GB of disk is free, even if your cleanup target is higher, and they no longer register with `fseventsd` every minute. Both add to what that service has to process.
