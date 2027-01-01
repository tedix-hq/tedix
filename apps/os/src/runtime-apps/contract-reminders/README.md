# Contract reminders

Build the importable template with `bun apps/os/scripts/build-contract-reminders-starter.ts`
from the repository root. Install it in the workspace that owns the register
and bind the `register` slot to that workspace's sheet Output. Set the tab name
and column labels in the app settings; the
defaults are tab `Reminders` and columns `Contract`, `Notice date`,
`Recipient ID`, `Muted`, and `Contract document`. Either named columns or a first row of headings
works. The first terms save adds any missing `Start date`, `Term (months)` and
`Notice period (days)` columns to the register.

Open **Edit contract terms** on a contract to preview and save its last
notice day. The app adds the term in calendar months to the start date,
clamps to the last day of a shorter month, then subtracts the notice period
in calendar days. A date already entered in `Notice date` stays in use
even when terms are saved. To use the calculation for that contract, clear
the entered date in the register. The upcoming list includes today and the
60th day after today in UTC. To record a renewal, update the terms on that
contract only.

Use `Yes` or `No` for `Muted`. The reminder is two calendar months before
the last notice day, with the same month-end clamping. To set or replace a recipient,
choose an active teammate in the app. The app checks the organization roster
on load and before saving, and saves only with the exact register revision
that you reviewed. People need team-read access to check active recipients.
Saving terms or reassigning needs build access to the app and edit access to the sheet.

The app shows reminder setup, including muted, overdue and unowned entries.
It does not schedule, send or confirm reminder delivery.

For each contract, paste the link to its Tedix document (`/outputs/<id>`) or
its document ID into `Contract document`. Keep the same document when a
contract renews; update its terms or its entered notice date. A document can contain
the agreement file. Linking it does not share it with the assignee.

With build access, choose **Review task** on a future notice within the next 60 days.
Review the active recipient, source and due date, then
choose **Create assigned task**. This creates proposed Work in the same
workspace. The review is due on the reminder date or today if that date
passed, always before the notice deadline. Muting a reminder does not disable
manual task creation. An unchanged term has one task per source document and
notice date, including after a retry by another teammate. Earlier tasks stay
linked under **Earlier notice tasks** when the date changes.

Workspace agents and named tedis can use their existing authorized member
and file operations to read the same register and update the three terms cells
or the recipient cell. Preserve any entered notice date and keep other cells
unchanged. For reassignment, check the person is active and use the member's
user ID rather than their display name.

For tasks, use the authorized Work list filtered by workspace and source
document, and the existing Work create operation with `workspaceId`,
`sourceDocumentId`, `sourceDocumentTaskKey` (`contract-notice:YYYY-MM-DD`),
`dueDate` and the active recipient as the accountable owner. The same key
reuses the existing proposal. Review and acceptance rules still apply.
