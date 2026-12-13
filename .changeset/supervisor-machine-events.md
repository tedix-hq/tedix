---
"@tedix/cli": patch
---

The supervisor's heartbeat now reports recent watchdog kills, runner exits, supervisor restarts, failed health reports, CLI updates and each runner checkout's push queue depth, so a tedi can read them with `list_dispatcher_health` instead of the local `supervisor.log`.
