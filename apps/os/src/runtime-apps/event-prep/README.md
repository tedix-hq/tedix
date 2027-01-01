# Event prep

Build the starter with `bun apps/os/scripts/build-event-prep-starter.ts`.
Install a copy for each event in the organizer's workspace. Bind the app's
`project` slot to the linked Tedix project and grant Work read and due-date
updates. The app includes project tasks in this workspace and tasks filed
directly in the project.

Set the event day and enter **Days before** on the prep tasks that should
move with it. Each event supports 20 linked tasks. Review the old and new
dates before applying. Clear a rule to keep that task's current date.
Dates entered directly in Work stay fixed, including a different date saved
on a previously linked task. Review the latest dates again if a task was
edited while the preview was open.

Applying a review uses the signed-in person's Work edit permissions. A save
can stop if a task changes or becomes unavailable during application. Earlier
updates remain visible in Work. Reload and review the remaining dates before
applying again. Closed and repeating tasks are outside the prep schedule.
