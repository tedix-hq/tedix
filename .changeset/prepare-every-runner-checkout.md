---
"@tedix/cli": patch
---

The dispatcher now installs a checkout's Bun dependencies for every executor before its run starts, not only for Devin. Check runs and other local runs can type-check and test without asking the person to install first. Repositories without a Bun lockfile are left as they are.
