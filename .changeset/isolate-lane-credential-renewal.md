---
"@tedix/cli": patch
---

Keep runner credentials working while an agent waits for a push or another
long task. A slow credential exchange no longer blocks other runs. Each run
retries independently, and credential failures no longer penalize the model.
