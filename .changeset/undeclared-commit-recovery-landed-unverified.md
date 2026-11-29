---
"@tedix/cli": patch
---

Keep Work open when settlement recovery finds landed commits without a valid result declaration: unless the Attempt's last note or result clearly says the scope is done, recovery now settles the Attempt as `landed_unverified` instead of `completed`, so a partial commit whose note reports remaining unfinished work is not closed prematurely.
