---
"@tedix/cli": minor
---

Add `tedix events webhook set <url> [--events <name[,name...]>]` to subscribe
an HTTPS receiver to Tedix events and `tedix events webhook delete` to remove
those subscriptions. Set uses your human OAuth sign-in and reads the receiver's
signing secret from `TEDIX_EVENT_WEBHOOK_SECRET`.
