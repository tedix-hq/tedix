---
"@tedix/cli": patch
---

Remove `tedix setup agents sync-opencode` and the password manager readiness in `tedix setup agents --status`. OpenCode now gets its providers only from the organization's Providers settings, whose keys are encrypted organization secrets; op:// and pass:// references are no longer copied to each machine.
