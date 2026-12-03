# Sheet Analytics Dashboard Starter (`client.tsx` + `@tedix/gadget-ui`)

Multi-tab workspace analytics dashboard written in TypeScript + JSX (`client.tsx` and `server.ts`) on `entry: "tedix:runtime/v1"`.

For standard read-only KPIs, charts and filtered sheet tables, start with the declarative Kumo surface (`entry: "tedix:app/catalog"` in `../declarative-dashboard/`) first — it renders natively in Tedix OS with no iframe. Use this `client.tsx` starter when you need custom client calculations (such as joining daily snapshot series with activity logs), sparkline tiles, or custom file export handlers (`tedix.registerExport`).

## Instant first paint, inputs and slots

`client.tsx` reads both sheets directly in the browser via `tedix.call("outputs.read", { slot })` in parallel so first paint never blocks on server facet warm-up. Bind two read-only Workspace Sheet Output slots in `resourceGrants`:

- `activity_sheet` (required): row-per-item log with date, channel, topic, title and numeric score columns.
- `snapshots_sheet` (optional): daily account snapshot sheet (`Date`, `Total score`, `Contributions`) for headline totals and the score line in the combo chart. If unbound, the dashboard still renders activity metrics and charts cleanly.

All visible wording, locale, slot names and sheet header names live in `config.settings` (`manifest.json`), never in code. Failed reads on the primary `activity_sheet` surface an explicit `<Alert>` rather than appearing as an empty sheet.

## Building blocks used

- `Page`, `Stack`, `Grid`, `Card`, `Tabs`, `EmptyState`, `Alert`
- `DateRangeFilter` (All time / 7d / 30d / 90d presets + custom `from`–`to` date range)
- `Metric` tiles with inline SVG sparklines
- `Chart` (`type="combo"` pairing a score line with daily activity bars)
- `HorizontalBars` and `DataTable` (instant search, column sorting and pagination)
- CSV export via `tedix.registerExport("exportCsv", ...)` and chat focus anchors via `useFocusAnchor`
