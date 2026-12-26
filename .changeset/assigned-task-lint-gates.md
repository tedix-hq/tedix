---
"@tedix/cli": patch
---

A tedi working on an assigned task in the Tedix repository can run `bun run lint:repo`, or one of its checks, and get the same result as in a normal checkout. They run on a copy of the task's files in the Docker container that already runs its Vite+ tests, without an approval card.
