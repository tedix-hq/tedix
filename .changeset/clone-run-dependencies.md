---
"@tedix/cli": patch
---

On macOS, runners now start a new run checkout from a copy-on-write clone of dependencies already installed for the same lockfile, so `bun install` no longer writes tens of thousands of files per run. Clones live in `~/.tedix/dependency-seeds` and are removed after three days unused.
