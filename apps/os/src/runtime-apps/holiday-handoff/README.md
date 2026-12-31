# Holiday handoff

Install these files as a runtime app in the workspace where people prepare
coverage. To produce an organization template definition, run
`bun apps/os/scripts/build-holiday-handoff-starter.ts` from the repository
root. No resource slots or app storage are required. The
`work.coverageHandoff` capability reads teammate and project choices and sends
one coordination item through Work under the signed-in person's permissions.

Paste existing Tedix OS links. The sender labels each link's readiness; the
app does not check the teammate's permissions. The teammate opens the handoff
in Work and can acknowledge receipt. Opening a source uses the teammate's
existing access. The handoff grants no permissions, ownership or approval role.

Agents can use the existing `create_work_interaction` tool with the
`metadata.coverageHandoff` format described by its input schema. The usual
agent write scope and organization rules apply.
