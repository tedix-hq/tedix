# Month close

Pick a month, one saved sheet, one owner note and 1–50 uploaded receipts from
the same workspace. Give the record a name and choose **Close month**. Each
link opens the exact saved version read-only. To replace a selection, choose
**Correct record** and give a reason. **Reopen month** records why the month was
reopened; closing it again leaves earlier closes and corrections in **History**.

The app keeps version references, the named record and its events in app
storage. Closing or correcting also keeps the chosen versions when older
auto-saves are cleaned up, including those of earlier closes. It does not copy
the files or change their permissions. All links
follow existing file access; a file that is permanently deleted or moved out
of the workspace may no longer open from the record.

## Add to a workspace

Run `bun apps/os/scripts/build-month-close-starter.ts` to produce the template
definition. An organization template owner can make that definition available
as **Month close** for workspace builders to add under **+ New → App**. Use one
instance per workspace. No input slots need to be connected: the manifest
grants version metadata for files the caller can read in this workspace.

Builders can close, correct and reopen. Signed-in users with app access can
read the history and open versions they still have access to. The same
operations are declared for authorized workspace agents and named tedis.
