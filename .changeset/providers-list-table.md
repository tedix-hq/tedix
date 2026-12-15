---
"@tedix/cli": patch
---

`tedix providers list` now prints a table with ID, Name, Kind, On, Status and Spend columns, and says "No providers are set up." when there are none. `--json` output gains each provider's `name`.
