# Translation review

Build the importable workspace blueprint from the repository root with
`bun apps/os/scripts/build-translation-review-starter.ts`.

Bind `translation_source` to the original Tedix Doc and `translation_copy`
to an existing translated Tedix Doc in the same workspace. To link the
copy, enter the saved source version it was translated from. Use the source
document's Version history to find that version.

Each card shows the old source text, new source text and current translation.
Edit the current wording in the review field and save that passage. Saving
without changing the reviewed text keeps the English wording as it is.
Refresh to check the latest saved versions. No translation service is called.

The app reviews in-place text changes to top-level headings and paragraphs.
It expects both documents to have corresponding blocks in the same order.
It stops if it detects a layout change, an unsupported source edit, or a
missing historical revision. Resolve open suggestions in Doc before saving
an update. No resources besides the copy are written. The source-version
link and each review are saved with the English text in a revision-checked
write. The app does not keep a second copy of either document.
