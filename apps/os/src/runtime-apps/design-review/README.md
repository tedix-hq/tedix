# Design review

Run `bun apps/os/scripts/build-design-review-starter.ts` from the repository
root to produce a workspace template definition. Install one app per review
packet. Set `config.settings.people` to verified Tedix user IDs and names
(`[{ "id": "<user ID>", "name": "<name>" }]`) and `designerId` to the ID of
one of those people. All reviewers also need access to the workspace app.
The installer can rename the three files before review. Keep their order and
kinds fixed: existing revisions and comments use those slot positions.

The designer uploads two pictures and uploads or pastes the copy in the app.
Picture uploads accept PNG, JPEG or WebP up to 1.08 MB each. Keep packets
small: the app allows 30 versions per file, 12,000 characters per copy version
and 200 comments per packet. Packets and uploads live in this app's storage.
Replacing a file in workspace Files does not update the packet; replace the
version from the review app. A new installation starts with an empty packet.

Tap opposite corners to select a picture region, or enter its coordinates as
percentages. Select up to 500 characters in the copy preview to anchor a
passage. Reload to see feedback from another reviewer. The designer accepts
or declines each point separately; decided points remain under **Decided**.

The app retains each original version and its selection. It shows a mapping
on replacement only if the original quotation occurs exactly once in the
latest copy, or if the new image has identical bytes and media type. Edited
images and missing or repeated quotations are marked **Could not map to
current version**. **Open original location** still opens the retained region
or passage. This avoids pointing a reviewer to a guessed location.

The workspace agent and named tedis can discover `list`, `read` and
`comment` through `list_os_app_operations`, `open_os_app` and
`invoke_os_app_operation`. Give each intended agent app access and add its
verified principal to `reviewAgents` as `{ "kind": "tedi", "id": "<principal ID>",
"name": "<name>" }` (use `external_agent` for an external agent). The designer
uses their own signed-in session to decide points and replace uploads.
Keep `privateCallData` enabled so call receipts omit review content.
