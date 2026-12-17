---
"@tedix/cli": patch
---

The scheduler holds new runs when the disk holding dispatcher checkouts has less than 100 GB free and reports the reason. Set `minAvailableDiskBytes` in the machine admission settings to change the floor.
