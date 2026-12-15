---
"@tedix/cli": patch
---

T3 runner runs no longer fail setup with "Add this repository as a project". On a busy machine, the runner could not list the repository's checkouts in time, registered the run folder as a new project, and then gave up. Every run now uses the project of the runner repository's main checkout, found without running Git, and never registers its run folder. The runner also removes projects that earlier versions registered for run folders once those runs are over.
