# Customer updates

Choose dated Work tasks from one linked project. Give each milestone a
customer-facing name, choose the week and select **Review update**. Review the
names and dates before choosing **Approve and publish**. If a date changes
after review, review again to see the current date. Work titles, descriptions,
owners, comments and links are team information and never populate the update.

Each approval adds a dated section to the customer document. Open the document
and use the existing Share controls to give the customer view access. A latest
version link shows the full publication history as it grows. A fixed version
link shows the history as it stood when you created the link. Publishing sends
no message. Keep this dedicated document for approved updates only.

Run `bun apps/os/scripts/build-customer-updates-starter.ts` from the repository
root for the organization template definition. Once the organization makes it
available, add **Customer updates** with **New → App** in the team's workspace.
Choose the linked Work project. The app creates a dedicated customer document.
For manual installations, bind `milestone_project` to a tenant-scoped Tedix
project and `customer_updates` to a new blank document in the same workspace.

Workspace agents and named tedis can use the app's `milestones`, `review` and
`publish` operations under the same app and resource access rules. Present the
returned review and get explicit approval before calling `publish` with it.
