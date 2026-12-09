---
"@tedix/cli": patch
---

Work assigned to the local tedi now stays with the tedi. Before, the tedi lane's tool choice could hand it to another tool such as Thread host, so a tedi-only task ran somewhere else. Routing can still wait to start it, but it no longer moves it.
