---
"@tedix/cli": patch
---

Return exit code 4 when a Home run is waiting for approval. In `--json` mode, the approval notice goes to stderr so the run summary on stdout remains valid JSON.
