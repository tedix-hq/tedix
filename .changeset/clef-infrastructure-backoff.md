---
"@tedix/cli": patch
---

Clef skips routes in infrastructure backoff when assigning Work or resuming a session after a runner restart. The runner log includes the latest failure that triggered the backoff.
