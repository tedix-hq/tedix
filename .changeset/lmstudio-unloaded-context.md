---
"@tedix/cli": patch
---

Routing now also skips an LM Studio model that is not loaded yet when the most context it can load with cannot hold the lane prompt, instead of starting a run that fails with `model_context_too_small`.
