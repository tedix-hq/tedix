# Quote handoff

Install a fresh copy for each quote. Generate an installable blueprint with
`bun apps/os/scripts/build-quote-handoff-starter.ts` from the repository root.
Bind these existing workspace files in the app's resource settings:

| Slot            | Resource                                    |
| --------------- | ------------------------------------------- |
| `price`         | The original price Sheet                    |
| `quote`         | The saved quote Sheet                       |
| `invoice_draft` | A dedicated blank Doc for the invoice draft |
| `order`         | A dedicated blank Doc for the order         |

The `versions` grant resolves and pins versions in the current workspace.
It needs no file binding. Use files and delivery Work that your teammate
already has permission to open.

Save the quote with these column labels on the active sheet. Builders can
configure the labels in the manifest, keeping the field order below.

| Item   | Currency | Quantity | Unit price | Unit | Tax rate | Net   | Tax   | Gross |
| ------ | -------- | -------- | ---------- | ---- | -------- | ----- | ----- | ----- |
| Plaque | EUR      | 2        | 35.00      | each | 19%      | 70.00 | 13.30 | 83.30 |
| Total  | EUR      |          |            |      |          | 70.00 | 13.30 | 83.30 |

Use one currency per quote and up to 100 lines. Enter amounts as numbers or
decimal text. If decimal places matter to the displayed amount, store it as
text. The app copies saved values, including the quote's own tax and totals.
It does not reprice, recalculate, issue an invoice, or contact anyone.

Save any revisions in the quote Sheet first, then reload the app to review the
figures and version. After the customer accepts that revision, confirm it in
the app. If you already recorded the acceptance in Decisions, paste the
existing decision link for that version. The app retains the link. The person
recording the acceptance confirms the customer's answer.

Paste the existing delivery Work links to include them in the order. Once the
documents are saved, paste the order link shown by the app into each Work
item's description. Assign the tasks through Work. A teammate
can open the order from a delivery task and follow the order's links to the
accepted quote and the saved invoice draft.

The app pins the exact Sheet versions and saves both Docs from one accepted
snapshot. Later saves to either Sheet cannot regenerate the documents. If the
first save is interrupted, use **Finish creating the documents**. It resumes
from the same snapshot using the original blanks and will stop if another
change occupies a destination. App storage retains the exact version refs
after both documents are saved.

Workspace agents can discover `read`, `accept`, and `finish` through
`list_os_app_operations` and use `invoke_os_app_operation` with their usual
permissions. `read` returns review figures before acceptance and saved refs
afterwards. A named tedi with workspace and Output version read scopes can
recover saved refs subject to source access. Creating the Docs requires a
builder's actor authority and a person who can confirm acceptance.

Run `bun apps/os/browser-tests/quote-handoff.spec.ts` for the fictional local
handoff. The spec uses the generic app renderer and the app's actual server
module with the local OS Output and Work fixtures.
