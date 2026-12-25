---
"@tedix/cli": patch
---

A runner started without `--project` leaves Work of a project that has its own runner with another repository on the same computer, so the Work no longer starts in the wrong repository. Work that names a repository, and projects without their own runner, start as before.
