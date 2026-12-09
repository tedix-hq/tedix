---
"@tedix/cli": patch
---

The CLI now reads provider kinds in the runner policy. Runners on older CLI versions rejected the newer providers config and kept routing on an older policy, so the new routes never ran. Releases are now also planned when a package the CLI bundles changes.
