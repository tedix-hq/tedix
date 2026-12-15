---
"@tedix/cli": patch
---

Keep runner heartbeats moving while the Mac saves session details. Each run now saves those details in the background so a slow save cannot hold up another run's heartbeat.
