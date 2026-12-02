---
"@tedix/cli": patch
---

Keep tedi turn request IDs stable across runner restarts, recover replies by run,
and back off while reply reads are unavailable. Prepare Cursor chats without
blocking the runner.
