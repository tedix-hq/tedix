# Weekly hours

The app owner opens **Weekly hours** in a private workspace, gives the five
submitters **Can use** access, and selects them and their projects in the setup
form. The owner who saves the setup is the lead. One installation serves one
team and project list; they are fixed after setup so old reports stay readable.

Each person adds one or more projects and clock times for each workday, or marks
the day **No work**. A week can be handed in when Monday to Friday are recorded.
The lead sees exactly which dates are missing, even before hand-in, but only
sees the entries after hand-in. **Simulate reminder** records the current
missing dates for just that person. It does not send a message.

After hand-in, the submitter can correct an entry with a reason. The history
retains the before and after values. The lead approves the displayed week
revision; a correction supersedes its previous approval and removes that
week from the totals until reapproval.

Choose a month to see approved durations by person and project. An entry that
ends earlier than it starts crosses midnight. The time before midnight counts
on the start date; the rest counts on the next date, including across months.
These are entered clock times, with no daylight-saving or timezone adjustments.
Only the start day counts toward weekly completion. Equal start and end are
invalid. Weekends are optional.

The app uses its own revisioned storage for entries, approvals and simulated
reminders. It does not need a sheet, a delivery connection or a model. One week
supports up to 70 entries and 30 corrections per person.

The workspace agent and a named tedi can discover `readWeek` and `readMonth`
using the standard app operations. Both require an authorized app session
with a linked lead or submitter identity; neither exposes another person's
draft. For entry, hand-in, corrections and approvals, open the app as the
authorized person. The app does not delegate those actions to an agent.

Build the installable blueprint definition with
`bun apps/os/scripts/build-weekly-hours-starter.ts`. It bundles Tedix's Sheet
duration parser and formatter into the runtime files, like other starters
that share product logic. No tenant or roster is bundled.
