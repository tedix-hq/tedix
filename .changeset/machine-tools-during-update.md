---
"@tedix/cli": patch
---

Keep a tedi's Mac tools running while the CLI updates itself. File reads and commands used to fail for about four minutes after each update, while the host agent waited for active runs. The machine tools now start again on the new CLI within seconds, go on through the host agent's own restart, and leave for an update only when no call is running.
