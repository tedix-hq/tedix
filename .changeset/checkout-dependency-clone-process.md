---
"@tedix/cli": patch
---

Run checkouts no longer wait many minutes for the shared Git lock on a busy Mac. Copying and moving a checkout's installed dependency folders now happens in a separate short-lived process, so a runner can keep finishing Git commands while it works.
