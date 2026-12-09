---
"@tedix/cli": patch
---

The dispatcher log now writes one `admitted` line per Attempt. A repeat poll of the same Attempt logs a rate-limited `admission-rechecked` line instead.
