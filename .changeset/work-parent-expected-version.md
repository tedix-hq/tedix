---
"@tedix/cli": patch
---

`tedix work parent` now sends `--expected-work-item-version`, so a stale parent change is refused instead of overwriting newer edits. Any other `tedix work` verb given that flag now exits with an error naming `work edit`, `work pause` and `work parent`, instead of dropping it silently.
