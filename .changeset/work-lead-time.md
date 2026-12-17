---
"@tedix/cli": patch
---

Add `tedix work lead-time [--project <id> [--epic <id>] | --objective <id>] [--json]` to show the median Work lead time for the last 7 days against the 7 days before. It reads the whole organization by default and prints `no data` for a week with no completed Work.
