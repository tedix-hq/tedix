---
"@tedix/cli": patch
---

Runners keep normal priority when the host agent is started by launchd or from
an agent's shell: it restarts itself as an Interactive launchd job, and
`tedix host-agent install` now installs one.
