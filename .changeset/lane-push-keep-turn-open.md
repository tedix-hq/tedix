---
"@tedix/cli": patch
---

The lane landing brief now tells agents to keep their turn open until `bun run push` prints its result, because a push still queued when the Attempt ends is refused at Work authorization.
