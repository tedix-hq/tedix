---
"@tedix/cli": patch
---

A tedi's run now continues when the runner restarts on a new CLI version. A changed model still ends it. If a run is lost, the tedi's next run continues in the same checkout with its commits and uncommitted files. When another agent takes over, the runner saves that work to a Git ref and names it in the new agent's instructions. The runner log says which checkout each run uses.
