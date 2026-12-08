---
"@tedix/cli": minor
---

`tedix supervise` now installs new stable CLI releases by itself. Every 10 minutes it checks `downloads.tedix.dev/latest.json`. When the release is newer than the installed binary, it downloads, verifies and installs it the way `tedix update` does, and runners restart onto it while their running tasks continue. Homebrew installs and the Tedix app's copy are left to their own updaters. Set `TEDIX_AUTO_UPDATE=0` for the supervisor to keep updating by hand only.
