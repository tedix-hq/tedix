# Publish handbook

Build the organization starter with
`bun apps/os/scripts/build-handbook-publication-starter.ts` from the repository
root. An organization can offer it through **New → App**. It creates two Docs.
To use an existing handbook, bind the draft slot to that Doc and the published
slot to a separate, dedicated Doc in the same workspace.

In the app settings, fill `reviewOwners` with `{ "id": "<Tedix person ID>",
"name": "<name>" }` entries for the people who can open the draft in this
workspace. Add and save headings in the draft. In **Section reviews**, select
a heading, assign a person and set a review date. You can flag it for review
before that date. The assigned person opens this app to see their sections;
dates earlier than today (UTC) are marked overdue. The app keeps assignments
private. Headings without a document anchor use their unique title, so check
the assignment if you rename one.

Write and compare saved versions in **Handbook draft**. A signed-in author
with build access enters a summary, a quote from the changed text and an effective date and
chooses **Review saved version**. The review shows which save will go out and
previews the text and note. **Approve and publish** records that author's
approval as the new saved version of **Published handbook**. If either Doc
changed since the review, the author reviews again. The effective date
describes when the rule takes effect; the new text goes out when published.

Intended readers with workspace and file access can choose **Follow** on the
published file. They receive one Inbox notice per approved publication with
the quoted passage and effective date. File mute stops these notices. An
explicit file follow continues to work while the workspace is muted. Tedix
checks current access before showing the notice.

In the published Doc's **Share** controls, add a named reader with view access
to the latest version. The same link shows the next approved text and its
change note on reopening. Keep the draft private and make changes to the
published Doc only through this app. If an earlier link already points at the
working draft, revoke it and invite the reader to the published Doc instead.
Guests read the updated document by reopening the shared link. The link does
not subscribe them to Inbox or grant workspace access.

The publication uses ordinary document text and structure, with link labels
as text. Uploaded files, embedded resources, protected sources and documents
with open suggestions cannot be published by this app.

Workspace chat and named tedis can use `publicationGuide` to prepare the
handoff and `sectionReviews` to read assignments within their access.
Builders can also use `saveSectionReview`. The author reviews and confirms
publication in the app.
