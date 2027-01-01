# Contract reminders

Build the importable template with `bun apps/os/scripts/build-contract-reminders-starter.ts`
from the repository root. Install it in the workspace that owns the register
and bind the `register` slot to that workspace's sheet Output. Set the tab name
and column labels in the app settings; the
defaults are tab `Reminders` and columns `Contract`, `Notice date`,
`Recipient ID`, and `Muted`. Either named columns or a first row of headings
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
It does not schedule, send or confirm delivery. The register is the source
of this plan; existing chat reminders, notification preferences, and file
permissions are separate.

Workspace agents and named tedis can use their existing authorized member
and file operations to read the same register and update the three terms cells
or the recipient cell. Preserve any entered notice date and keep other cells
unchanged. For reassignment, check the person is active and use the member's
user ID rather than their display name.
