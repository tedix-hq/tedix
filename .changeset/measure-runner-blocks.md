---
"@tedix/cli": patch
---

Runners stand still less often on a busy Mac that is low on disk space. The background app no longer measures every kept run folder in each cleanup, and it reads run records only when they change. Each runner now logs how long it stood still, every ten seconds.
