# Letter drafts

Build the importable workspace template with
`bun apps/os/scripts/build-letter-drafts-starter.ts`. Link the saved Tedix
document to `letter_template` and the workbook to `letter_source`. Both are
read-only Output slots. Write letter fields in the document as `{{Name}}`,
`{{Address|lines}}`, and so on. If the address field has another name, set
`config.settings.addressField` to match it.

Choose a visible worksheet, say whether the first numbered row is a header,
then match its columns to the document fields. The app makes a draft for every
data row, even if the row is blank. Drafts keep their original sheet row
numbers. You can correct a draft's fields without changing the sheet or
template. Review each complete letter individually; changing a field clears
that letter's review. A missing address or other empty field excludes the
letter from the download.

The download is one plain-text file with a numbered section for each reviewed,
complete letter, in sheet order. This app uses the saved text, including the
footer; it does not reproduce document formatting or images. Drafts and
reviews last while the app stays open. There is no sending, model call, or
shared storage. Agents with access can read the same source Outputs through
their existing file tools; the in-app review is the person's own.
