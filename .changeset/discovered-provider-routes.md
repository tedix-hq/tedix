---
"@tedix/cli": patch
---

Runners now offer each configured thread-host model through every provider the host can run it on, such as OpenCode's Azure and OpenRouter providers. Each provider keeps its own backoff and recent failures, so a provider that hits its limit stops getting Work while the other keeps going. Receipts name the harness, provider and model.
