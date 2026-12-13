---
"@tedix/cli": patch
---

Runner admission for a tool is one check that reports why a tool cannot take a run. A run refused for capacity no longer counts as a failed run in the tool's recent record, and a machine-held start is logged once per Work revision per hour.
