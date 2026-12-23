---
"@tedix/cli": patch
---

Share a Git fetch across runner checks waiting for the same repository lock. Checks arriving after the fetch starts request a fresh read, and each task still verifies its own commits.
