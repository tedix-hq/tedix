---
"@tedix/cli": patch
---

A lane's dispatcher folder now keys by workspace as well as organization and executor: the same executor installed for two workspaces of one organization runs as two dispatchers side by side instead of replacing each other. The supervisor moves a lane's existing runs, receipts, lock and log to the new folder name on its next start.
