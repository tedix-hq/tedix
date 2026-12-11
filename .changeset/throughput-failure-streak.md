---
"@tedix/cli": patch
---

The dispatcher no longer logs `throughput-report-failed` for a single failed runner throughput report. Unsent hours already go out with the next report. It now logs only when reports keep failing for 15 minutes or more, and the log names the actual error.
