---
"@tedix/cli": patch
---

`tedix work` list commands such as `approval-list`, `interaction-outbox-list`, `resource-list` and `scheduler` now refuse a `--limit` outside 1–100 with a clear message before contacting Tedix, instead of failing on the server. `work interaction-list` shows at most 5 open requests; a larger `--limit` now says so on stderr, and the help text says so too.
