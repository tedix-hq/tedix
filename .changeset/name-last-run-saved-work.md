---
"@tedix/cli": patch
---

When a task runs again, its instructions name the saved work of the run just before it first. Before, older checkouts could take all three places in that list when the last run's checkout had already been removed. A new checkout also no longer reuses a path whose saved work would be overwritten.
