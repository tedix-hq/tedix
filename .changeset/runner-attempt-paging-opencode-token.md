---
"@tedix/cli": patch
---

Runners can start Work that has more than 100 earlier Attempts. The OpenCode runner now pauses with a pre-flight failure when its config needs `CF_AI_GATEWAY_TOKEN` and neither the environment nor the Keychain supplies it, instead of failing each Attempt.
