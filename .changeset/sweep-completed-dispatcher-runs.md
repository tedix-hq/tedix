---
"@tedix/cli": patch
---

Archive retry checkouts in the dispatcher's cleanup pass when Tedix confirms the Work is complete and its commit is on main. Keep the run brief and logs, preserve local changes in Git, and check the checkout's filesystem before creating a run folder.
