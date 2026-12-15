---
"@tedix/cli": patch
---

`read_runner_state` now counts every dispatcher event by type over the window (and one named event, such as `disk-low`, when you pass `event`), reading the rotated log when the window reaches back past it. `read_storage` now lists run folders by state (running, deferred, settling, settled and so on) with folder counts and bytes, and the ten largest folders.
