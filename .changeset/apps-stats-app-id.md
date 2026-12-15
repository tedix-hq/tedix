---
"@tedix/cli": patch
---

`tedix apps stats <app-id>` works again when given an app UUID. It sent the id under the wrong field name, so the lookup was always refused.
