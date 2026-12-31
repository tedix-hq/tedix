# Receipt reconciliation

Add this starter only to a workspace that wants a month-close receipt check.
Build the template definition from the repository root with
`bun apps/os/scripts/build-receipt-reconciliation-starter.ts`. The definition
contains one standard runtime app and no resource grants. Set the currency
and locale in manifest settings when installing it.

Download or export the month's bank CSV and receipt register and select
them in the app with the corresponding originals. The register is a
CSV with `filename,reference,amount`; the bank CSV uses `reference,amount`.
Use exact references, one currency for the entire batch, and one receipt per
bank line. The register is manual: the app doesn't infer dates, currencies,
references or amounts from files. Keep different files under distinct names.
Files can have any format; the contents are compared with SHA-256. Correct
source metadata in a working copy, then select it and review again.

The app explains why each unresolved bank line was left out. For identical
files it shows all names and register entries, and only counts the chosen
copy if it satisfies the same unique reference and exact cent amount
checks. Different files with a shared reference are never treated as
confirmed duplicates. Bank amounts with a leading minus are treated as
debits. Supply debit lines only. Use no more than 500 rows or receipts, 1 MB
per CSV and 20 MB per receipt. Results and choices last only while this
review is open. Nothing is written to workspace storage or back to a file.
