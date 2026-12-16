---
"@tedix/cli": patch
---

Removing an agent's Tedix sign-in from the macOS Keychain no longer puts the agent's credential in a process argument where other local programs could read it; it goes to `security` on stdin. Each Keychain call now gives up after 10 seconds instead of hanging on a locked Keychain.
