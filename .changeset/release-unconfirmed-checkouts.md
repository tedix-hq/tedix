---
"@tedix/cli": patch
---

`tedix lane serve` releases idle checkouts after an hour when settlement cannot be confirmed, including runs that never received an Attempt. It keeps run logs and evidence in place and reports what it kept.
