---
"@tedix/cli": patch
---

A login renewal that times out no longer ends the sign-in when the server is only slow. The CLI keeps listening for the reply in the background for four more minutes and saves it, so the next command works without `tedix login`. The sign-in request to the owner waits until the reply can no longer arrive.
