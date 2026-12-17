# Declarative Kumo Catalog Dashboard (`tedix:app/catalog`)

Recommended default for read-only workspace dashboards, KPIs, charts, and filtered sheet views. Tedix OS renders `tedix:app/catalog` natively with Kumo components (`MetricGrid`, `DateRangeFilter`, `Tabs`, `Card`, `Chart`, `HorizontalBars`, `DataTable`) — no `client.tsx`, `server.ts`, iframe, or server cold start.

## Setup

1. Create a workspace app (`create_os_gadget`) and save its manifest (`revise_os_gadget`) using this `manifest.json` (`files` omitted), adapting titles, descriptions, slot names, and column headers to the organization's sheets and language.
2. Bind `activity_sheet` and `snapshots_sheet` in the workspace to Sheet Outputs (`providerId: "tedix"`, `resourceType: "output"`) with `outputs.read` in `resourceGrants`.
3. Configure `emptyTitle` and `emptyDescription` on `DataTable` elements so unbound or empty date windows explain what to check next.
4. When custom client workflows, shared KV state, or governed writes are needed later, export the catalog config to an editable `client.tsx` app (`exportCatalogSurfaceToTsx` in `@tedix/api-contract/utils/catalog-surface-export` or **Export to TSX** in OS) or embed a `SandboxSlot` element for just the custom panel.
