# Weekly tasks

This workspace app shows proposed and accepted tasks by accountable owner,
including unassigned tasks. Pick any day to see its Monday–Sunday week. Only
tasks with a due date in that week count. Date-only values and timestamps use
their recorded calendar day. Counts describe tasks, not effort or capacity.

Open a task from its owner card and use **Change owner** on the task page if
you have permission. Return to the app and choose **Reload** to see the revised
counts. Owner changes use the existing task editor and audit history. The app
stores no data and has only a `work.read` grant on the linked project.

## Add to a workspace

Run `bun apps/os/scripts/build-weekly-tasks-starter.ts` from the repository
root to produce the template revision's definition. An organization template
owner can make that definition available as **Weekly tasks**. In a workspace,
choose **+ New → App → Weekly tasks**, select a linked project and choose
**Add**. The gallery sets the selected project slot, project ID and OS origin.

For a local or manual installation, use the manifest and files in the
definition directly. Bind `settings.slot` to an active tenant-scoped Tedix
project resource, and set `settings.projectId` and `settings.baseUrl` to the
bound project ID and OS origin.

The app's `dueTasks` read operation accepts `from`, `through`, and an optional
`offset`. An authorized agent can also use the existing Work list with
`projectId`, `openOnly: true`, and `dueDays: { from, through }`. Owner edits
use the standard Work specification update and its version and access checks.
