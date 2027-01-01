# Call follow-ups

Build the importable workspace blueprint with
`bun apps/os/scripts/build-call-follow-ups-starter.ts`.

Bind `call_note` to the original Tedix Doc and `call_summaries` to a separate
saved Doc with the current summaries, in the same workspace. To include more
summary Docs, add their slot names to `settings.summarySlots` and give each
slot `outputs.read` and `outputs.write` grants. Keep the original read-only.

Enter the old and corrected names, then choose **Preview correction**. Check
the before and after text for each saved summary and linked task. Clear anything
you want to leave as is and choose **Confirm selected changes**. Open the
original separately to read the transcript and its version history.

The app matches whole names as written, including names split by formatting.
It looks up Work through its saved source-document relationship in the
workspace. Only summary text and the title and description of reviewed tasks
can change. It does not change owners, dates, acceptance criteria, the original
note, or chat. It does not call a model or update or send any message or request.

Saves use the reviewed Doc revision or Work version and the signed-in person’s
existing permissions. Each record reports its own save result. Preview again
after a conflict or interrupted save; successful updates no longer match the
old name. Resolve any open suggestions in a summary Doc before editing it here.
Copied text outside the configured Docs and genuinely linked tasks cannot be found.
