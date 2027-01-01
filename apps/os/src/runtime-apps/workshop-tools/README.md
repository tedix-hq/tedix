# Workshop tools

Run `bun apps/os/scripts/build-workshop-tools-starter.ts` from the repository
root to produce a workspace template definition. Install into the workshop's
workspace and set `config.settings.roster` to the verified Tedix user IDs and
names of teammates who already have access to the workspace and app:
`[{ "id": "<user ID>", "name": "<display name>" }]`. The app checks both
Tedix's caller identity and this roster for human calls. Keep the roster
current when the team changes. Owners and handoff recipients are selected
from that list; historic names and IDs remain in the event record.

Register each tool with a location, responsible teammate and last check.
The interval is in whole calendar days. The month's list includes all statuses
with a next check in that month, including damaged tools. Loan and return
change availability separately from responsibility. A damaged return requires
a note and photo; it prevents subsequent loans. There is no repair/release
operation in this starter.

Each tool has a stable ID shown on its detail screen; keep the ID to find the
tool again. History runs oldest to newest and records the verified caller on
each event. The app stores status, responsibility and history together in
workspace app storage. A damage event opens the first version of its
workspace upload, which routine revision cleanup retains. Keep that file in
the workspace; deleting a file removes access to the original. If the photo
uploads but a concurrent change prevents saving the return, the upload
remains in Files and no damage event is recorded.

The workspace agent and an authorized named tedi use the same four operations
(`list`, `history`, `register`, `update`) through `list_os_app_operations`,
`open_os_app` and `invoke_os_app_operation`. An agent can provide the ID and
revision ID of an existing original workspace photo; a person can add one
from the return form. Keep `privateCallData` enabled so run receipts do not
include borrowers, notes or photo references. Install each copy in its own
workspace or app; templates do not carry the prior app's storage.
