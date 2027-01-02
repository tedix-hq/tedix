---
"@tedix/cli": patch
---

When Tedix will not settle a stopped paused run over an unread owner update, the runner now holds it, says why once on the Work, and checks again every 15 minutes instead of every two. Update the Tedix server before this CLI: an older server refuses even a person's Stop, which is then held until the owner cancels the update request or the hold expires.
