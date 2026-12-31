# Collect replies

Use **+ New → App → Collect replies** or ask the workspace agent to add
the template. The installer makes a dedicated response sheet. An installation
holds one collection.

Save five questions and an email list. In the app's **Share** menu, create a
living **Anyone with the link** link with **Can use** access, then refresh the
app. Review the addresses and confirm invitations. Choose **Open invitation
email** for each person and send the draft in your mail app. Tedix records
replies, not mail delivery.

Personal links let their holders submit once and read back their own answers.
Keep them private. The app share address alone does not open a form; guests
cannot read the response sheet through the app.

Saving the collection and submitting an answer refresh the dedicated sheet
through a publisher-authorized interaction trigger. The sheet includes pending
rows and is owned by the app; make edits to answers through the collection
flow. If a write is delayed or fails, the organizer can retry from the app.

The demo installs the same manifest and files with sample recipients and a
seeded share link. It simulates delivery and opens the personal links directly.

To prepare the shared template revision for publication, run
`bun apps/os/scripts/build-reply-collection-starter.ts` from the checkout root.
Use its JSON as the **Collect replies** blueprint definition, publish it, and
set its visibility to `catalog`.
