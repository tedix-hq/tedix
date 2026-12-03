import { describe, expect, it } from "vite-plus/test";
import {
	CATALOG_SURFACE_ENTRY,
	CatalogSurfaceConfigSchema,
} from "../schemas/os-catalog-surface";
import { OsGadgetManifestWriteSchema } from "../schemas/os-workspaces";
import { validateAppSource } from "./app-source-validation";
import {
	exportCatalogSurfaceToTsx,
	normalizeA2uiToCatalogSurface,
	projectWorkbookSheetRows,
	resolveCatalogValue,
} from "./catalog-surface";

describe("catalog surface schema and resolvers", () => {
	const dashboardConfig = CatalogSurfaceConfigSchema.parse({
		version: 1,
		title: "Community Signals",
		subtitle: "Sheet-backed declarative Kumo analytics",
		state: {
			window: { preset: "all" },
		},
		dataSources: {
			signals: {
				slot: "signals_sheet",
				dateColumn: "Date",
			},
		},
		root: "main",
		elements: {
			main: {
				type: "Stack",
				children: ["filter", "kpis", "trendCard", "tableCard"],
			},
			filter: {
				type: "DateRangeFilter",
				label: "Time range",
				statePath: "/window",
				allowCustomRange: true,
			},
			kpis: {
				type: "MetricGrid",
				columns: 3,
				metrics: [
					{
						label: "Total items",
						value: {
							$sheet: {
								source: "signals",
								op: "count",
								dateFilterPath: "/window",
							},
						},
					},
					{
						label: "Total upvotes",
						value: {
							$sheet: {
								source: "signals",
								op: "sum",
								column: "Upvotes",
								dateFilterPath: "/window",
							},
						},
						badge: "+14%",
					},
					{
						label: "Latest score",
						value: {
							$sheet: {
								source: "signals",
								op: "latest",
								column: "Karma",
							},
						},
					},
				],
			},
			trendCard: {
				type: "Card",
				title: "Activity & Score",
				children: ["combo"],
			},
			combo: {
				type: "Chart",
				label: "Daily score and replies",
				chartType: "combo",
				categories: ["2026-11-30", "2026-12-01", "2026-12-02"],
				series: [
					{ name: "Score", type: "line", values: [118, 125, 131] },
					{ name: "Replies", type: "bar", values: [3, 5, 4] },
				],
			},
			tableCard: {
				type: "Card",
				title: "Recent signals",
				children: ["rowsTable"],
			},
			rowsTable: {
				type: "DataTable",
				caption: "Signals",
				searchable: true,
				data: {
					$sheet: {
						source: "signals",
						op: "rows",
						dateFilterPath: "/window",
					},
				},
				columns: [
					{ key: "Date", label: "Date" },
					{ key: "Channel", label: "Channel", format: "badge" },
					{ key: "Upvotes", label: "Upvotes", align: "end", format: "number" },
				],
			},
		},
	});

	it("validates tedix:app/catalog manifests and rejects missing roots", () => {
		expect(
			OsGadgetManifestWriteSchema.safeParse({
				entry: CATALOG_SURFACE_ENTRY,
				capabilities: [],
				config: dashboardConfig,
			}).success,
		).toBe(true);

		expect(
			OsGadgetManifestWriteSchema.safeParse({
				entry: CATALOG_SURFACE_ENTRY,
				capabilities: [],
				config: {
					version: 1,
					root: "missing",
					elements: {
						only: { type: "Separator" },
					},
				},
			}).success,
		).toBe(false);
	});

	it("projects workbook sheet rows and evaluates date-filtered aggregations", () => {
		const rows = projectWorkbookSheetRows({
			kind: "sheet",
			workbook: {
				sheets: [
					{
						id: "s1",
						title: "Signals",
						rows: [
							[
								{ input: "Date", value: "Date" },
								{ input: "Channel", value: "Channel" },
								{ input: "Upvotes", value: "Upvotes" },
								{ input: "Karma", value: "Karma" },
							],
							[
								{ input: "2026-10-01", value: "2026-10-01" },
								{ input: "Hardware", value: "Hardware" },
								{ input: "10", value: 10 },
								{ input: "105", value: 105 },
							],
							[
								{ input: "2026-12-01", value: "2026-12-01" },
								{ input: "Deals", value: "Deals" },
								{ input: "22", value: 22 },
								{ input: "131", value: 131 },
							],
						],
					},
				],
			},
		});
		expect(rows).toHaveLength(2);
		const nowMs = Date.parse("2026-12-02T12:00:00Z");
		const sources = dashboardConfig.dataSources!;

		expect(
			resolveCatalogValue(
				{
					$sheet: {
						source: "signals",
						op: "sum",
						column: "Upvotes",
						dateFilterPath: "/window",
					},
				},
				{ window: { preset: "all" } },
				sources,
				{ signals: rows },
				nowMs,
			),
		).toBe(32);

		expect(
			resolveCatalogValue(
				{
					$sheet: {
						source: "signals",
						op: "sum",
						column: "Upvotes",
						dateFilterPath: "/window",
					},
				},
				{ window: { preset: "7d" } },
				sources,
				{ signals: rows },
				nowMs,
			),
		).toBe(22);

		expect(
			resolveCatalogValue(
				{ $sheet: { source: "signals", op: "latest", column: "Karma" } },
				{},
				sources,
				{ signals: rows },
				nowMs,
			),
		).toBe(131);
	});

	it("normalizes Google A2UI adjacency payloads and exports TSX code", async () => {
		const normalized = normalizeA2uiToCatalogSurface({
			beginRendering: { root: "rootCard" },
			dataModelUpdate: {
				contents: [{ key: "headline", valueString: "Weekly Summary" }],
			},
			surfaceUpdate: {
				components: [
					{
						id: "rootCard",
						component: {
							Card: {
								title: "A2UI Card",
								children: { explicitList: ["heading", "refreshBtn"] },
							},
						},
					},
					{
						id: "heading",
						component: {
							Text: {
								text: { path: "/headline" },
								usageHint: "h2",
							},
						},
					},
					{
						id: "refreshBtn",
						component: {
							Button: {
								label: { literalString: "Refresh" },
								variant: "primary",
							},
						},
					},
				],
			},
		});
		expect(normalized.root).toBe("rootCard");
		expect(
			resolveCatalogValue(
				(normalized.elements.heading as { text: any }).text,
				normalized.state ?? {},
			),
		).toBe("Weekly Summary");

		const tsx = exportCatalogSurfaceToTsx(dashboardConfig);
		// The export is a runnable client.tsx: it compiles in the app runtime and
		// keeps sheet bindings live instead of passing raw `$sheet` specs to UI.
		await validateAppSource(
			async () => new Response(JSON.stringify({ valid: true })),
			{ "server.ts": "export class App {}", "client.tsx": tsx },
		);
		expect(tsx).toContain('call("outputs.read", { slot: source.slot })');
		expect(tsx).toContain('"slot": "signals_sheet"');
		expect(tsx).toContain(
			'value={readPath(state, "/window") ?? { preset: "all" }}',
		);
		expect(tsx).toContain("allowRange");
		expect(tsx).toContain("values: toNumbers([118,125,131])");
		expect(tsx).toContain(
			'rows={toRows(resolve({"$sheet":{"source":"signals","op":"rows","dateFilterPath":"/window"}}))}',
		);
		expect(tsx).toContain('{ key: "Upvotes", label: "Upvotes", end: true');
	});
});
