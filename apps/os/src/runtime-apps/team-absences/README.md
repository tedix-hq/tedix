# Team absences

Run `bun apps/os/scripts/build-team-absences-starter.ts` from the repository
root to produce a workspace template definition. Install it in the workspace
used by the team. Configure these settings on the installed app before opening
requests.

- `roster` contains one entry per person, with their verified Tedix user ID in
  `id` and display name in `name`. Set `manager: true` for each reviewer.
  Give team members at least **Use** access. Restrict app editing and template
  administration to trusted managers. Builders control the code and settings.
- `workingDays` uses 0 for Sunday through 6 for Saturday. The example uses
  Monday through Friday. Add public holidays and other closures to `closures`
  with a local date in `day` (`YYYY-MM-DD`) and a label in `name`.
- `minimumPresent` sets the staffing floor for each morning and afternoon.
  The example requires two people. Counts use the configured roster and
  exclude approved absences. Pending requests also appear in a separate
  projection of what would happen if all were approved.

A request can span up to 31 calendar days with the same duration each day.
Weekends and closures outside the working calendar are skipped. Use separate
requests for days with different durations. A manager can approve or decline
someone else's pending request. The record retains the original submission,
each change, and the decision or withdrawal. Keep the roster current so the
staffing counts use the people who actually cover the team. If the working
calendar changes over a pending request, the requester must update its dates
before approval.

Reasons and history are held in the app's private server SQL and are returned
only through the requester's or configured manager's view. Keep
`config.privateCallData` enabled so run receipts omit call data. The team plan and
its CSV contain approved dates, names, time away, and closure labels.

In a workspace or named tedi chat, discover `list_os_app_operations`,
`open_os_app`, and `invoke_os_app_operation`. Use `teamPlan` to read the same
reason-free projection as the screen and CSV. `read`, `save`, and `withdraw`
require a verified roster member acting on their own requests. `decide`
requires the signed-in manager. Agents can surface the coverage for an
authorized requester or manager and direct the manager to **Review requests**
to make their decision.
