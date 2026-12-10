---
"@tedix/cli": patch
---

OpenCode Work on the organization's own Amazon Bedrock key now opens on a Mac with no AWS profile and no Bedrock entry in its OpenCode config. Before, OpenCode hid its Bedrock models while the runner set up the session, so the key's model was refused before the Attempt's credentials arrived.
