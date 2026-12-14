---
"@tedix/cli": patch
---

Runner-launched OpenCode runs keep their sessions in a database inside the run folder instead of the shared `~/.local/share/opencode/opencode.db`, so concurrent runs no longer fail with "database is locked". Run cleanup removes it with the run; OpenCode sign-ins in `auth.json` still apply.
