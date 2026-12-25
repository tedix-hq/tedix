---
"@tedix/cli": patch
---

On a Mac, the host agent now warns you once when the macOS file event service (`fseventsd`) uses more than 2 GiB of memory. It saves a list of running processes and tells you how to restart the service. Runners keep working.
