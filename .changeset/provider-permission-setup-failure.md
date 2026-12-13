---
"@tedix/cli": patch
---

When a model provider refuses a call because its account lacks a cloud
permission (for example Amazon Bedrock's `aws-marketplace:Subscribe`), the
runner now settles the Attempt as a provider setup failure that names the
missing permission. It pauses only that model route, so other models on the
same provider keep running, and no longer reports it as a sign-in failure.
