---
"@tedix/cli": minor
---

`tedix audit search` pages through your organization's audit events with the API filters and `--cursor`, printing the next cursor as `nextCursor` under `--json`. `tedix audit export` writes them as CSV or JSON Lines to stdout or `-o <file>` and says when a capped export left events out.
