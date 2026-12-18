---
"@tedix/cli": patch
---

Saving a login no longer erases other saved logins when `credentials.json` is unreadable or written by a newer CLI. The CLI now moves that file to `credentials.json.unreadable-<timestamp>` before saving, so its contents stay on disk.
