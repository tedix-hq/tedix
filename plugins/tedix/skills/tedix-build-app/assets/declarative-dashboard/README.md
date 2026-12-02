# Declarative Kumo Catalog Dashboard (`tedix:app/catalog`)

Zero-code workspace dashboard rendered natively with Tedix OS Kumo components (`MetricGrid`, `DateRangeFilter`, `Tabs`, `Card`, `Chart`, `HorizontalBars`, `DataTable`) — no `client.js`, `server.js`, or iframe needed.

## Setup

1. Create a workspace app and revise its `manifest` with this `manifest.json` (adapting titles, labels, slot names, and column headers to the organization's sheets).
2. Bind `activity_sheet` and `snapshots_sheet` to Workspace Sheet Outputs with `outputs.read`.
3. If custom client behavior is needed later, export the config to an editable `client.tsx` app using `exportCatalogSurfaceToTsx(config)` (`@tedix/api-contract/utils/catalog-surface`) or embed a `SandboxSlot` element for one panel.
