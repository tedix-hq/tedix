# Receipt review

Add this starter to a workspace that collects receipt photos. From the source
checkout, build its template definition with
`bun apps/os/scripts/build-receipt-review-starter.ts`. Install only in the
workspace that needs it. The app uses the workspace’s own Files, with no
provider connection or model calls. Give contributors workspace access and
permission to upload files. People with build or owner access review receipts.
Keep the workspace private to the people handling the expense records.

Open the app on a phone and choose **Receipt photo** to take a photo or select
one. Enter only what you can read. JPEG, PNG, WebP, GIF and AVIF photos up to
20 MiB are supported. If a phone stores a format the browser cannot open,
choose or take a compatible photo. Open **Your receipts** to reply to a
correction request with a note, amended details or a retake.

Open the original from the review queue. Ask for a correction on the affected
row, then compare the reply and match it to that row. The original and any
retakes stay in Files. A row needs an amount, currency and date and an explicit
review before it counts. Totals group by the currency entered and never convert
currencies. Photos with the same bytes, or rows with the same entered merchant,
date, amount and currency, are possible copies. Compare the photos and choose
whether the expenses should count separately or a copy should be excluded.
Excluding a row leaves its photo and correspondence available.

Workspace agents and tedis with access can discover `list`, `submit`, `reply`
and `review` in the app’s operations. They use the same row versions and review
permissions as the screen. Supply existing workspace photo and revision IDs for
submissions or retakes. Open the exact output version returned with the row.
