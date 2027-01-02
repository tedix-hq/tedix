---
"@tedix/desktop": patch
---

In a live Control Mac session, a written sound name such as "[noise]" in the middle of "Stop" no longer breaks the word apart, if the sound arrives within 1.2 seconds of the first half and the rest within 2.4 seconds. Longer pauses, or a sound name left unfinished inside the word, can still lose the Stop.
