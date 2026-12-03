---
"@tedix/cli": patch
---

`lane serve` no longer fails a finished run whose result declaration names the right Work Item but echoes a different Work version, contract version or outcome text. It settles with the admitted values and records a warning that names each drifted field (expected and received). A result naming another Work Item still fails, and the failure now says which field differed. Check briefs for Codex runners ask for unrelated result fields to be null.
