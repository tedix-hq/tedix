# Work progress

This read-only runtime app compares Work across an area's project, one epic, or
the area projects linked to a workspace. Reload reads Work again. The app
stores no data.

## Area progress starter

Run `bun apps/os/scripts/build-area-progress-starter.ts` from the
checkout root to produce the template revision's `definition` JSON. Create or
revise the **Area progress** template with that definition, publish it, and
set its visibility to `catalog` to list it across organizations.

In a workspace with an active Tedix project resource, choose **+ New → App**,
select the linked Work area on **Area progress**, and choose **Add**. The card
does not run the app in preview. On Add, the gallery sets `settings.slot`,
`settings.projectId`, and `settings.baseUrl` for the selected area and OS
origin. The template enables `settings.areaSummary` to show the weekly counts,
comparison with the previous week and open decisions alongside the existing
project details.

## Manual installation

Build the browser file from the checkout root with
`bun build apps/os/src/runtime-apps/work-progress/client.tsx --target browser --format esm --production --define 'import.meta.env.DEV=false' --outfile /tmp/work-progress-client.js`.
Install the output as `client.js` with the adjacent `server.js` and this
README. The bundle includes the OS versions of Kumo and ECharts so the
sandbox can draw without a network request.

Start from the adjacent manifest. Set `config.settings.baseUrl` to the OS
origin. Bind each project to an active workspace resource with provider
`tedix` and resource type `project`. Add one `work.read` resource grant per
slot used by the copy.

- For an area, set `settings.projectId` and `settings.slot` to its binding.
- For an epic, add `settings.epicId` to the project copy's settings. The epic
  must belong to the bound project, and the view counts its linked Work in
  that project.
- For the overview, set `settings.areas` to an array of
  `{name, projectId, slot}` entries for the workspace's linked areas. Remove
  the single-scope settings from that copy. Set `settings.areaSummary: true`
  to show running, ready and blocked Work and open decisions for the signed-in
  viewer. The overview reads the same accepted-Work readiness projection used
  by MCP. Running means an active, unexpired Attempt; blocked includes admission
  blockers and items awaiting evaluation. Scheduled Work and Work under a
  landed Check are excluded unless they have a live Attempt. Counts cover at
  most the latest 250 accepted items in each area and are marked when partial.
  Decisions show the first page of the viewer's open Work requests in that area,
  with links to the original requests; other recipients' requests stay private.
  Each area also shows Work completed and landed in the last 7 days with the
  change from the week before, and how much Work is still open now.

Open counts include proposed and accepted Work. Moving uses the live Attempt
holders from the Work CLI projection. Stuck, moving, waiting and landed
counts can overlap. Stuck combines active blocking edges with Work Map's
stalled, held and awaiting approval signals. A plus sign marks a count from
partial Work Map coverage. Dependency labels link to Work inside the bound
project. Dates come from the first recorded Attempt and closure. An open
wave's bar extends to the last read time.
