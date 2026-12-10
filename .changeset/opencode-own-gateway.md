---
"@tedix/cli": patch
---

Run OpenCode coding Work on one of the organization's own gateways. A route or Work model pin such as `gateway/acme/openai/gpt-6-mini` now runs OpenCode on a provider that reaches Tedix's relay to that gateway, with an Attempt-scoped key the runner gets for the admitted Attempt (`tedix work provider-credential`), kept in memory only. The session and Attempt report the gateway, such as `gateway/acme`, as the provider.
