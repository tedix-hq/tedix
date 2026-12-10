---
"@tedix/cli": minor
---

`tedix work create --executor opencode --model key/aws-bedrock/<model>` pins a new Work Item to an exact model, including the organization's own Amazon Bedrock key. The model is checked against the organization's enabled providers and models when the Work is created.
