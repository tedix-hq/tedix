---
"@tedix/cli": patch
---

`tedix work` now stops before claiming anything when the external-agent principal has Work access but not `mcp:catalog.read`, and says how to enroll a principal that has it. `tedix agent start` and `tedix agent enroll` show the same notice for such a principal, and a first `tedix agent enroll --agent-scopes` that grants Work access without `mcp:catalog.read` is refused. The CLI never adds the permission or replaces the existing identity.
