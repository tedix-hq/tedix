# Bookings

Book a shared room, van or camera. A workspace admin adds things under
**Manage things** and can limit each one to chosen people. Everyone books a time
on one day, optionally weekly for up to 26 weeks, and cancels their own
bookings. Only a workspace admin can cancel someone else's; being able to build
apps is not enough. The week is shown as seven columns, or as seven
rows in a narrower pane. A phone shows one day as a list.

Two bookings of one thing can't overlap. A weekly booking is all or nothing: if
any week is taken, nothing is booked and the message names the taken weeks.

The workspace agent and named tedis can discover `list`, `book` and `cancel`
through `list_os_app_operations` and `invoke_os_app_operation`. `book` and
`cancel` work only when the agent acts for a signed-in person, and the booking
is that person's. An agent can cancel what that person could cancel. Things are
set up in the app.
