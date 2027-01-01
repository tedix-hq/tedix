# Quarter close

In your team’s workspace, choose **New → App**, then **Add** next to **Quarter close**. Open an
ended calendar quarter, name the scorecard, and choose a carry-forward
decision for every goal you want to include. Use the existing Weekly goal
check-in to enter any missing readings and their sources.
A workspace holds one Quarter close; adding it again opens the one you have.

The scorecard compares the current goal target with the latest reading dated
inside the selected quarter (UTC). It shows the target date and the reading
date and source. Both rising and falling targets are supported. The app saves
one immutable scorecard per calendar quarter, with 1–24 selected goals. It
does not change goals, schedule new work, or count completed tasks. Open the
same quarter later to see the saved numbers, even if the goals have changed.

The `goals.read` grant uses the organization’s existing goal-read permissions;
it does not require a linked sheet or project. Workspace owners and builders
with that access can close quarters. People with use access and goal-read
permission can read the saved scorecard. Workspace chat and named tedis use
the same declared `recent`, `read`, `goals` and `close` operations, subject to
their app role, goal-read scope and normal write approval.
