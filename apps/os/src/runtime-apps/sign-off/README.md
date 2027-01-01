# Sign-off

Get one version of a Tedix document approved by two to five people, one after
the other. Build the starter from the repository root with
`bun apps/os/scripts/build-sign-off-starter.ts`; an organization can offer it
through **New → App**. It creates one Doc, or bind the `signoff_document` slot to
an existing Doc in the workspace. One installation covers one document.

The person who made the document, or a workspace administrator, chooses the
people in order and starts. Only people who can already open the document in
this workspace are listed. The person whose turn it is gets a comment mention on
the document in their Inbox, then reads the saved version in the app and
approves it or asks for changes with a reason. A change request stops the order.
If the text changes, nobody can answer the older version; the app says which
version the answers belong to and offers to start again. Earlier sign-offs stay
in the app.

A sign-off does not lock, publish or send the document. It records answers by
signed-in Tedix people and is not an electronic signature. Uploaded files,
pictures and other embedded content, and documents with protected sources, are
refused rather than shown in part.

Workspace chat and named tedis can use `signoffGuide` to prepare the handoff and
`signoffStatus` to read the state. Choosing people and answering stay with the
people.
