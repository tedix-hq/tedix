# Publish handbook

Build the organization starter with
`bun apps/os/scripts/build-handbook-publication-starter.ts` from the repository
root. An organization can offer it through **New → App**. It creates two Docs.
To use an existing handbook, bind the draft slot to that Doc and the published
slot to a separate, dedicated Doc in the same workspace.

Write and compare saved versions in **Handbook draft**. A signed-in author
with build access enters a reader-facing summary and effective date and
chooses **Review saved version**. The review shows which save will go out and
previews the text and note. **Approve and publish** records that author's
approval as the new saved version of **Published handbook**. If either Doc
changed since the review, the author reviews again. The effective date
describes when the rule takes effect; the new text goes out when published.

In the published Doc's **Share** controls, add a named reader with view access
to the latest version. The same link shows the next approved text and its
change note on reopening. Keep the draft private and make changes to the
published Doc only through this app. If an earlier link already points at the
working draft, revoke it and invite the reader to the published Doc instead.
The app sends no messages and grants no workspace access.

The publication uses ordinary document text and structure, with link labels
as text. Uploaded files, embedded resources, protected sources and documents
with open suggestions cannot be published by this app.

Workspace chat and named tedis can use the read-only `publicationGuide`
operation to prepare the handoff. The author reviews and confirms in the app.
