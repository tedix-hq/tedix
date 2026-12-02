# Sheet Analytics Dashboard Starter (`client.tsx` + `@tedix/gadget-ui`)

Multi-tab workspace analytics dashboard written in TypeScript + JSX (`client.tsx` and `server.ts`) on `entry: "tedix:runtime/v1"`.

## Inputs and slots

Bind two read-only Workspace Sheet Output slots in `resourceGrants`:

- `activity_sheet`: row-per-item log with date, channel, topic, title and numeric score columns.
- `snapshots_sheet`: optional daily account snapshot sheet (`Date`, `Total score`, `Contributions`) for headline totals and the score line in the combo chart.

All visible wording, locale, slot names and sheet header names live in `config.settings` (`manifest.json`), never in code.

## Building blocks used

- `Page`, `Stack`, `Grid`, `Card`, `Tabs`
- `DateRangeFilter` (All / 7d / 30d / 90d presets + custom `from`–`to` date range)
- `Metric` tiles with inline SVG sparklines
- `Chart` (`type="combo"` pairing a score line with daily activity bars)
- `HorizontalBars` and `DataTable` (instant search, column sorting and pagination)
- CSV export via `tedix.registerExport("exportCsv", ...)`
