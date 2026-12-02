---
"@tedix/cli": patch
---

Renewing a session credential no longer waits on a machine-wide lock. Cleanup of the old `external-agent-credentials.json` file now happens when sessions or profiles are saved, so runners renewing at the same time don't queue behind each other.
