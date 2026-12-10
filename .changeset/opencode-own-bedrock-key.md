---
"@tedix/cli": patch
---

Run OpenCode coding Work on the organization's own Amazon Bedrock key. A route or Work model pin such as `key/aws-bedrock/us.amazon.nova-micro-v1:0` now runs OpenCode on its Bedrock provider with temporary credentials the runner gets for the admitted Attempt (`tedix work provider-credential`), kept in memory only. The session and Attempt report `key/aws-bedrock` as the provider. A pin to another model on a direct OpenCode route now runs the pinned model.
