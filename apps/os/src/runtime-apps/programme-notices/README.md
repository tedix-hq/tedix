# Programme notices

In a private event workspace, create the programme in the app's document
and share that file with **Anyone with the link** using the latest saved
version. Keep RSVP answers, dietary and access notes in the private contacts
sheet or other private files. Fill the contacts sheet with **Name**, **Email**
and **Role** columns. Use `guest` for guests and `helper` for people assigned
to help. The app reads those three columns from the active sheet only.

After a saved edit, the organizer who created the public link can open
**Programme notices**, compare the last two saved text previews and open the
latest public programme. The email preview always contains a short notice
and the public link. Choose recipients and select **Send to selected people**.
Saving or opening the programme sends nothing. Each person receives their own
email. **Sent** means the transport accepted the email. **Send unconfirmed**
means Tedix cannot confirm acceptance. Check before contacting that person
again. The app keeps send status for the version being reviewed, including
across reloads.

Build the organization starter with
`bun apps/os/scripts/build-programme-notices-starter.ts`. For an existing
programme, bind the `programme` slot to the published document and the
`contacts` slot to the private sheet in the same workspace. Email requires a
configured share sender and the transactional email binding. Local demo
sending is disabled.
