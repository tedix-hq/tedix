---
"@tedix/cli": patch
---

When a task runs again, its instructions name the saved work of the run just before it first. Before, older checkouts could take all three places in that list when the last run's checkout had already been removed. Unfinished files are now also found when another agent's runner on the same Mac left them, and a new checkout no longer reuses a name under which other work is saved.
