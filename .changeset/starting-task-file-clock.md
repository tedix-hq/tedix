---
"@tedix/cli": patch
---

Dispatcher health no longer drops a task that started preparing right after the dispatcher started. File times can read a few milliseconds behind the system clock, which made the new receipt look left over from before the start.
