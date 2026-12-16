---
"@tedix/cli": patch
---

`tedix work admission-get`, `admission-replace`, `attempt-grant` and `provider-credential` accept a short Work id prefix, as other Work commands do, and send the full id. `tedix work admission-get <id>` no longer needs `--input`.
