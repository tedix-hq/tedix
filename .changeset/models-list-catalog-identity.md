---
"@tedix/cli": patch
---

`tedix models list` now shows the same prices and context sizes as the chat model picker: gateway models and renamed Azure deployments are priced from their models.dev model, and gateway models without one use the organization's configured gateway price.
