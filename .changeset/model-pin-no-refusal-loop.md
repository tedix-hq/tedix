---
"@tedix/cli": patch
---

Stop the dispatcher from opening a new thread-host session every minute only to refuse it as "not the pinned" model. When tiered routing passes over a Work's model preference, for example on a retry or for a model no route lists, the Work now runs on the routed model. A session that comes up on another model than its route asked for now sends the next pass to another route.
