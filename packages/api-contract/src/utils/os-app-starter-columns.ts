import {
	CATALOG_SURFACE_ENTRY,
	CatalogSurfaceConfigSchema,
	type CatalogSurfaceConfig,
} from "@tedix/api-contract/schemas/os-catalog-surface";
import type { OsGadgetManifest } from "@tedix/api-contract/schemas/os-gadgets";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
import type { ProjectedSheetRow } from "@tedix/api-contract/utils/catalog-sheet-rows";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { workbookFromProjection } from "@tedix/api-contract/utils/os-output-content";

type ColumnKind = "date" | "number" | "category" | "text";
export type StarterColumn = { name: string; kind: ColumnKind };

/** The declarative surface of a `tedix:app/catalog` starter, or null. */
export function starterCatalogSurface(
	manifest: OsGadgetManifest,
): CatalogSurfaceConfig | null {
	if (manifest.entry !== CATALOG_SURFACE_ENTRY) return null;
	const parsed = CatalogSurfaceConfigSchema.safeParse(manifest.config);
	return parsed.success ? parsed.data : null;
}

/** A column's kind guessed from its header, for apps that only name columns. */
function kindFromName(name: string): ColumnKind {
	if (/date|day|time|created|updated/i.test(name)) return "date";
	if (
		/score|count|total|votes?|amount|price|quantity|number|contributions?|hours|minutes|value|revenue|cost/i.test(
			name,
		)
	)
		return "number";
	if (
		/status|priority|channel|topic|category|type|owner|stage|team/i.test(name)
	)
		return "category";
	return "text";
}

function addColumn(
	columns: Map<string, ColumnKind>,
	name: string | undefined,
	kind?: ColumnKind,
) {
	if (!name || name === "__categories__") return;
	const known = columns.get(name);
	if (!known || known === "text")
		columns.set(name, kind ?? known ?? kindFromName(name));
}

function catalogColumns(surface: CatalogSurfaceConfig) {
	const bySource = new Map<string, Map<string, ColumnKind>>();
	const columnsOf = (source: string) => {
		let columns = bySource.get(source);
		if (!columns) bySource.set(source, (columns = new Map()));
		return columns;
	};
	for (const [source, { dateColumn }] of Object.entries(
		surface.dataSources ?? {},
	))
		addColumn(columnsOf(source), dateColumn, "date");
	const visit = (value: unknown) => {
		if (Array.isArray(value)) return value.forEach(visit);
		if (!isRecord(value)) return;
		const query = value.$sheet;
		if (isRecord(query) && typeof query.source === "string") {
			const columns = columnsOf(query.source);
			if (typeof query.groupBy === "string")
				addColumn(columns, query.groupBy, "category");
			if (typeof query.column === "string")
				addColumn(
					columns,
					query.column,
					query.op === "rows" ? undefined : "number",
				);
			return;
		}
		Object.values(value).forEach(visit);
	};
	for (const element of Object.values(surface.elements)) {
		visit(element);
		if (element.type !== "DataTable") continue;
		const data: unknown = element.data;
		const query = isRecord(data) ? data.$sheet : undefined;
		if (!isRecord(query) || typeof query.source !== "string") continue;
		for (const column of element.columns)
			addColumn(
				columnsOf(query.source),
				column.key,
				column.format === "number"
					? "number"
					: column.format === "badge"
						? "category"
						: undefined,
			);
	}
	const bySlot = new Map<string, StarterColumn[]>();
	for (const [source, columns] of bySource) {
		const slot = surface.dataSources?.[source]?.slot;
		if (slot)
			bySlot.set(
				slot,
				[...columns].map(([name, kind]) => ({ name, kind })),
			);
	}
	return bySlot;
}

/**
 * The sheet columns a starter reads, per slot. A declarative surface names
 * them in its queries and tables. A coded app may name columns by slot under
 * `config.settings.slotColumns`; older starters can use the shared
 * `config.settings.columns` map. A slot with no known columns is absent.
 */
export function starterSlotColumns(
	manifest: OsGadgetManifest,
): Map<string, StarterColumn[]> {
	const surface = starterCatalogSurface(manifest);
	if (surface) return catalogColumns(surface);
	const settings = isRecord(manifest.config) ? manifest.config.settings : null;
	const named = isRecord(settings) ? settings.columns : null;
	const slotColumns =
		isRecord(settings) && isRecord(settings.slotColumns)
			? settings.slotColumns
			: null;
	const columns = new Map<string, ColumnKind>();
	if (isRecord(named))
		for (const header of Object.values(named))
			if (typeof header === "string") addColumn(columns, header);
	const shared = [...columns].map(([name, kind]) => ({ name, kind }));
	const bySlot = new Map<string, StarterColumn[]>();
	for (const grant of manifest.resourceGrants ?? [])
		if (grant.operations.includes("outputs.read")) {
			const slotHeaders = slotColumns?.[grant.slot];
			const list = Array.isArray(slotHeaders)
				? slotHeaders
						.filter((header): header is string => typeof header === "string")
						.map((name) => ({ name, kind: kindFromName(name) }))
				: shared;
			if (list.length > 0) bySlot.set(grant.slot, list);
		}
	return bySlot;
}

const SAMPLE_ROWS = 24;
const SAMPLE_DAYS = 12;
/** Uneven on purpose, so grouped bars and daily totals differ. */
const CATEGORY_PATTERN = [0, 0, 0, 1, 1, 2, 0, 3, 1, 0, 2, 0];

/**
 * Made-up rows under a starter's own column headers, oldest first, so its
 * preview draws charts and tables before any sheet is connected. The values
 * follow from the row number alone: the same starter always previews alike.
 */
export function starterSampleRows(
	columns: readonly StarterColumn[],
	today: Date,
	rowCount?: number,
): ProjectedSheetRow[] {
	const dayMs = 86_400_000;
	const count = rowCount ?? SAMPLE_ROWS;
	return Array.from({ length: count }, (_, index) => {
		const daysAgo = SAMPLE_DAYS - 1 - Math.floor((index * SAMPLE_DAYS) / count);
		const row: ProjectedSheetRow = {};
		for (const { name, kind } of columns)
			row[name] =
				kind === "date"
					? new Date(today.getTime() - daysAgo * dayMs)
							.toISOString()
							.slice(0, 10)
					: kind === "number"
						? 12 + ((index * 37 + name.length * 11) % 60)
						: kind === "category"
							? `${name} ${"ABCD"[CATEGORY_PATTERN[index % CATEGORY_PATTERN.length]!]}`
							: /^id$/i.test(name)
								? `ITEM-${101 + index}`
								: `${name} ${index + 1}`;
		// The default activity preview is uneven; an explicit row count is used
		// for sheets such as daily totals, where every row represents one day.
		return rowCount === undefined && index % 5 === 4 ? null : row;
	}).filter((row): row is ProjectedSheetRow => row !== null);
}

/** Sample rows as the sheet an app with its own code reads through `outputs.read`. */
export function starterSampleSheet(
	columns: readonly StarterColumn[],
	today: Date,
	rowCount?: number,
): Extract<OsOutputContent, { kind: "sheet" }> {
	const headers = columns.map(({ name }) => name);
	const grid = {
		kind: "sheet" as const,
		columns: headers,
		rows: starterSampleRows(columns, today, rowCount).map((row) =>
			headers.map((header) => row[header] ?? null),
		),
	};
	return { ...grid, workbook: workbookFromProjection(grid) };
}

/**
 * How many of a starter's columns a sheet has, when that is enough to call it
 * the sheet the starter is meant to read: at least half of them, and one that
 * is not a date. Almost every sheet has a "Date", which says nothing about it.
 */
export function sheetColumnMatch(
	wanted: readonly StarterColumn[],
	headers: ReadonlySet<string>,
): number {
	const found = wanted.filter(({ name }) => headers.has(name));
	return found.some(({ kind }) => kind !== "date") &&
		found.length * 2 >= wanted.length
		? found.length
		: 0;
}
