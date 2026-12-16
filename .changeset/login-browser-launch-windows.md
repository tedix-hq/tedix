---
"@tedix/cli": patch
---

`tedix login` on Windows now opens the full sign-in address instead of cutting it at the first `&`. Opening a browser from `tedix login` or `tedix open` gives up after 5 seconds when the launcher does not return, and login then prints the address to open by hand.
