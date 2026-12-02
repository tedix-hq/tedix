---
"@tedix/cli": patch
---

Move lane authentication and host session-token reuse off the older companion
credential file. Read both profile-store versions and add `agent migrate-store`
for use after upgrading and restarting every runner to CLI 0.41.4 or newer.
Migration preserves principal and session identities, moves harness-family slots
to principal slots, lets companion tokens expire, and switches to version 2 to
enforce the reader version. Ordinary writes preserve the existing store version.
