---
"@tedix/cli": patch
---

A local model whose loaded context cannot hold the lane prompt is left out of routing, with a plain reason. A failure caused by too small a context now says so and names the model, instead of `credential_exchange`.
