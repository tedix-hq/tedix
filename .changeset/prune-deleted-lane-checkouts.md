---
"@tedix/cli": patch
---

`tedix lane serve` now clears Git's record of a run checkout whose folder an agent deleted itself. Before, the dispatcher's lock kept these records forever, and they piled up in the runner repository.
