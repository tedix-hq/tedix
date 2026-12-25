---
"@tedix/cli": patch
---

`lane serve` now retries every finished run's waiting settlement at the start of each pass, before it admits new Work. Before, it retried one such run at the end of a pass. On a busy lane a pass can take 20 minutes, so other finished runs lost their leases while they waited, and their Work ran again. The runner also keeps renewing a waiting run's lease for up to an hour instead of 20 minutes.
