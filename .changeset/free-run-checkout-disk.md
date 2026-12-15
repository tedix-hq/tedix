---
"@tedix/cli": patch
---

Runners remove settled run checkouts reliably. A checkout that an interrupted removal left half-deleted no longer blocks its own cleanup, a run waiting only on telemetry no longer keeps its checkout, refused cleanups are retried within ten minutes, and new checkouts no longer receive the CMS templates' dependencies.
