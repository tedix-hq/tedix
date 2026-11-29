---
"@tedix/cli": patch
---

Scope runner deployment verification of released apps (desktop, CLI) to changes in their own source, so shared-package commits that Ship certifies as Worker deploys no longer hold Work waiting on an unowed Desktop or CLI release manifest, while direct changes to `apps/desktop` or `packages/cli` still wait on publication.
