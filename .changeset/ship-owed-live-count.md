---
"@tedix/cli": patch
---

The machine tool `read_ship_owed` counts each Ship surface's owed commits for current main, from the commit the surface reports as deployed over its paths in Ship's surface list. It no longer reports owed counts as unknown while a Ship is queued or running.
