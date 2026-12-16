---
"@tedix/cli": patch
---

Runners with many runs on one agent identity no longer time out renewing their Tedix credentials. A run now renews its five-minute credential about a minute before it stops being usable instead of about two and a half minutes before, the credential's lifetime counts from when the request was sent rather than from when it joined the queue, and the exchange queue takes a turn every 2.2 seconds, within the server's limit of 30 a minute. Together these let one identity keep about 80 runs renewed instead of about 50.
