---
"@tedix/cli": patch
---

When a run settles, the runner now stops dev servers and file watchers still running in its run folder, whether they were started by the agent or by a session the runner did not launch. It sends SIGTERM, then SIGKILL after five seconds, logs what it stopped, and never touches processes outside the folder.
