# Contract reminders

Build the importable template with `bun apps/os/scripts/build-contract-reminders-starter.ts`
from the repository root. Install it in the workspace that owns the register
and bind the `register` slot to that workspace's sheet Output. Set the tab name
and column labels in the app settings; the
defaults are tab `Reminders` and columns `Contract`, `Notice date`,
`Recipient ID`, and `Muted`. Either named columns or a first row of headings
works. Other columns and tabs remain untouched.

Enter the last date for giving notice as `YYYY-MM-DD`, and use `Yes` or `No`
for `Muted`. The reminder is two calendar months earlier, clamped to the
last day of the target month if necessary. To set or replace a recipient,
choose an active teammate in the app. The app checks the organization roster
on load and before saving, and saves only with the exact register revision
that you reviewed. People need team-read access to check active recipients.
Reassigning also needs build access to the app and edit access to the sheet.

The app shows reminder setup, including muted, overdue and unowned entries.
It does not schedule, send or confirm delivery. The register is the source
of this plan; existing chat reminders, notification preferences, and file
permissions are separate.

Workspace agents and named tedis can use their existing authorized member
and file operations to read the same register and update its recipient
cell. Check the person is active and keep all other cells unchanged. The
recipient column stores the member's user ID rather than their display name.
