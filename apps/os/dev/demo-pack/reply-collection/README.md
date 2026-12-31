# Collect replies

This local demo app uses the generic runtime renderer. It has one collection
per installation. Bind `replies` to a dedicated sheet, and set `shareUrl` to
the app's own public **use** link and `sheetUrl` to its private sheet.

The organizer saves five questions and an email list, reviews the addresses,
then confirms simulated delivery. Open a reply link from the simulated outbox
to act as that recipient in the demo. Treat each personal link like a password:
its holder can submit once. Guests do not get a response-sheet grant.

Saving the collection and submitting an answer refresh the dedicated sheet
through a publisher-authorized interaction trigger. The sheet includes pending
rows and is owned by the app; make edits to answers through the collection
flow. If a write is delayed or fails, the organizer can retry from the app.

No email provider or external transport is connected.
