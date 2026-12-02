import type { JsonValue } from "../schemas/common";
import {
	CatalogSurfaceConfigSchema,
	type CatalogDynamicValue,
	type CatalogElement,
	type CatalogSheetAggregation,
	type CatalogSheetSource,
	type CatalogSurfaceConfig,
} from "../schemas/os-catalog-surface";
import type { OsOutputContent } from "../schemas/os-workspaces";
import { isRecord } from "./is-record";

export type ProjectedSheetRow = Record<
	string,
	string | number | boolean | null
>;

/** Read a slash-delimited state path (`/filters/period` or `filters.period`). */
export function readStatePath(
	state: Record<string, unknown>,
	rawPath: string,
): unknown {
	const parts = rawPath.replace(/^\/+/, "").split(/[/.]/).filter(Boolean);
	let cursor: unknown = state;
	for (const part of parts) {
		if (!isRecord(cursor) || !Object.hasOwn(cursor, part)) return undefined;
		cursor = cursor[part];
	}
	return cursor;
}

/** Immutably set a slash-delimited state path, returning the updated state object. */
export function writeStatePath(
	state: Record<string, JsonValue>,
	rawPath: string,
	value: JsonValue,
): Record<string, JsonValue> {
	const parts = rawPath.replace(/^\/+/, "").split(/[/.]/).filter(Boolean);
	if (parts.length === 0) return state;
	const clone = structuredClone(state);
	let cursor: Record<string, JsonValue> = clone;
	for (let i = 0; i < parts.length - 1; i++) {
		const key = parts[i]!;
		const next = cursor[key];
		if (!isRecord(next)) {
			cursor[key] = {};
		}
		cursor = cursor[key] as Record<string, JsonValue>;
	}
	cursor[parts[parts.length - 1]!] = value;
	return clone;
}

/** Extract header-keyed rows from a Tedix Sheet Output (`columns`/`rows` or named workbook tab). */
export function projectWorkbookSheetRows(
	content: OsOutputContent | Record<string, unknown> | null | undefined,
	sheetTitle?: string,
): ProjectedSheetRow[] {
	if (!content || !isRecord(content) || content.kind !== "sheet") return [];

	const wb = isRecord(content.workbook) ? content.workbook : null;
	const wbSheets = Array.isArray(wb?.sheets) ? wb.sheets : [];
	if (sheetTitle && wbSheets.length > 0) {
		const matched = wbSheets.find(
			(s) =>
				isRecord(s) &&
				typeof s.name === "string" &&
				s.name.trim().toLowerCase() === sheetTitle.trim().toLowerCase(),
		);
		if (isRecord(matched) && Array.isArray(matched.rows)) {
			const cols = Array.isArray(matched.columns) ? matched.columns : [];
			const colHeaders = cols.map((c, idx) =>
				isRecord(c) && typeof c.label === "string" && c.label.trim()
					? c.label.trim()
					: `col_${idx + 1}`,
			);
			return extractWorkbookGridRows(matched.rows, colHeaders);
		}
	}

	if (Array.isArray(content.columns) && Array.isArray(content.rows)) {
		const headers = content.columns.map((c, i) =>
			String(c ?? `col_${i + 1}`).trim(),
		);
		const out: ProjectedSheetRow[] = [];
		for (const rawRow of content.rows) {
			if (!Array.isArray(rawRow)) continue;
			const row: ProjectedSheetRow = {};
			let nonEmpty = false;
			headers.forEach((h, idx) => {
				const v = rawRow[idx] ?? null;
				if (v !== null && v !== "") nonEmpty = true;
				row[h] =
					typeof v === "number" || typeof v === "boolean" || v === null
						? v
						: String(v);
			});
			if (nonEmpty) out.push(row);
		}
		return out;
	}

	if (
		wbSheets.length > 0 &&
		isRecord(wbSheets[0]) &&
		Array.isArray(wbSheets[0].rows)
	) {
		const cols = Array.isArray(wbSheets[0].columns) ? wbSheets[0].columns : [];
		const colHeaders = cols.map((c, idx) =>
			isRecord(c) && typeof c.label === "string" && c.label.trim()
				? c.label.trim()
				: `col_${idx + 1}`,
		);
		return extractWorkbookGridRows(wbSheets[0].rows, colHeaders);
	}
	return [];
}

function extractWorkbookGridRows(
	gridRows: readonly unknown[],
	colHeaders: readonly string[],
): ProjectedSheetRow[] {
	if (gridRows.length === 0) return [];
	const firstRow = Array.isArray(gridRows[0]) ? gridRows[0] : [];
	const useFirstRowAsHeader =
		colHeaders.length === 0 ||
		colHeaders.every((h) => /^([A-Z]+|col_\d+)$/.test(h));
	const headers = useFirstRowAsHeader
		? firstRow.map((cell, idx) => {
				const raw = isRecord(cell) ? cell.value : cell;
				const text = raw == null ? "" : String(raw).trim();
				return text || `col_${idx + 1}`;
			})
		: colHeaders;
	const startIdx = useFirstRowAsHeader ? 1 : 0;
	const out: ProjectedSheetRow[] = [];
	for (let r = startIdx; r < gridRows.length; r++) {
		const cells = Array.isArray(gridRows[r]) ? (gridRows[r] as unknown[]) : [];
		const row: ProjectedSheetRow = {};
		let nonEmpty = false;
		headers.forEach((header, idx) => {
			const cell = cells[idx];
			const val = isRecord(cell)
				? (cell.value ?? cell.input ?? null)
				: (cell ?? null);
			if (val !== null && val !== "") nonEmpty = true;
			row[header] =
				typeof val === "number" || typeof val === "boolean" || val === null
					? val
					: String(val);
		});
		if (nonEmpty) out.push(row);
	}
	return out;
}

export interface CatalogDateFilterValue {
	preset?: string;
	from?: string;
	to?: string;
}

function parseIsoDay(raw: unknown): number | null {
	if (typeof raw !== "string" || !raw.trim()) return null;
	const match = /^(\d{4}-\d{2}-\d{2})/.exec(raw.trim());
	const ms = Date.parse(match ? `${match[1]}T00:00:00Z` : raw.trim());
	return Number.isFinite(ms) ? ms : null;
}

export function filterRowsByDateWindow(
	rows: readonly ProjectedSheetRow[],
	dateColumn: string | undefined,
	filter: unknown,
	nowMs: number = Date.now(),
): ProjectedSheetRow[] {
	if (!dateColumn || !filter) return [...rows];
	const f: CatalogDateFilterValue =
		typeof filter === "string"
			? { preset: filter }
			: isRecord(filter)
				? (filter as CatalogDateFilterValue)
				: {};
	const preset = f.preset ?? "all";
	if (preset === "all") return [...rows];

	const dayMs = 86_400_000;
	const now = new Date(nowMs);
	const utcMidnight = Date.UTC(
		now.getUTCFullYear(),
		now.getUTCMonth(),
		now.getUTCDate(),
	);
	let minMs: number | null = null;
	let maxMs: number | null = null;

	if (preset === "7d" || preset === "this_week") {
		minMs = utcMidnight - 6 * dayMs;
	} else if (preset === "30d" || preset === "this_month") {
		minMs = utcMidnight - 29 * dayMs;
	} else if (preset === "90d") {
		minMs = utcMidnight - 89 * dayMs;
	} else if (preset === "range") {
		minMs = f.from ? parseIsoDay(f.from) : null;
		const parsedTo = f.to ? parseIsoDay(f.to) : null;
		maxMs = parsedTo !== null ? parsedTo + dayMs - 1 : null;
	}

	if (minMs === null && maxMs === null) return [...rows];
	return rows.filter((row) => {
		const ts = parseIsoDay(row[dateColumn]);
		if (ts === null) return false;
		if (minMs !== null && ts < minMs) return false;
		if (maxMs !== null && ts > maxMs) return false;
		return true;
	});
}

function toNumber(v: unknown): number {
	if (typeof v === "number") return Number.isFinite(v) ? v : 0;
	if (typeof v === "string") {
		const n = Number(v.replace(/,/g, "").trim());
		return Number.isFinite(n) ? n : 0;
	}
	return 0;
}

export function evaluateCatalogSheetQuery(
	spec: CatalogSheetAggregation["$sheet"],
	sources: Readonly<Record<string, CatalogSheetSource>>,
	sheetsBySource: Readonly<Record<string, readonly ProjectedSheetRow[]>>,
	state: Record<string, unknown>,
	nowMs?: number,
): unknown {
	const sourceDef = sources[spec.source];
	const baseRows = sheetsBySource[spec.source] ?? [];
	const filterVal = spec.dateFilterPath
		? readStatePath(state, spec.dateFilterPath)
		: undefined;
	const rows = filterRowsByDateWindow(
		baseRows,
		sourceDef?.dateColumn,
		filterVal,
		nowMs,
	);

	switch (spec.op) {
		case "rows":
			return spec.limit ? rows.slice(0, spec.limit) : rows;
		case "count":
			return rows.length;
		case "sum": {
			if (!spec.column) return 0;
			return rows.reduce((acc, row) => acc + toNumber(row[spec.column!]), 0);
		}
		case "avg": {
			if (!spec.column || rows.length === 0) return 0;
			const sum = rows.reduce(
				(acc, row) => acc + toNumber(row[spec.column!]),
				0,
			);
			return Math.round((sum / rows.length) * 10) / 10;
		}
		case "latest": {
			const last = rows.at(-1);
			if (!last) return "–";
			return spec.column ? (last[spec.column] ?? "–") : last;
		}
		case "groupBy": {
			const key = spec.groupBy;
			if (!key) return [];
			const counts = new Map<string, number>();
			for (const row of rows) {
				const group = String(row[key] ?? "").trim();
				if (!group) continue;
				const weight = spec.column ? toNumber(row[spec.column]) : 1;
				counts.set(group, (counts.get(group) ?? 0) + weight);
			}
			return [...counts.entries()]
				.sort((a, b) => b[1] - a[1])
				.slice(0, spec.limit ?? 10);
		}
		case "series": {
			const key = spec.groupBy ?? sourceDef?.dateColumn;
			if (!key) return [];
			const buckets = new Map<string, number>();
			for (const row of rows) {
				const raw = String(row[key] ?? "").trim();
				if (!raw) continue;
				const label = /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : raw;
				const val = spec.column ? toNumber(row[spec.column]) : 1;
				buckets.set(label, (buckets.get(label) ?? 0) + val);
			}
			const sorted = [...buckets.entries()].sort((a, b) =>
				a[0].localeCompare(b[0]),
			);
			return spec.column === "__categories__"
				? sorted.map(([k]) => k)
				: sorted.map(([, v]) => v);
		}
	}
}

/** Resolve any `CatalogDynamicValue` against current `state` and bound sheet rows. */
export function resolveCatalogValue(
	value: CatalogDynamicValue | undefined,
	state: Record<string, unknown>,
	sources: Readonly<Record<string, CatalogSheetSource>> = {},
	sheetsBySource: Readonly<Record<string, readonly ProjectedSheetRow[]>> = {},
	nowMs?: number,
): unknown {
	if (value === undefined || value === null) return value;
	if (isRecord(value)) {
		const rec = value as Record<string, unknown>;
		if (typeof rec.$state === "string") {
			return readStatePath(state, rec.$state);
		}
		if (typeof rec["@path"] === "string") {
			return readStatePath(state, rec["@path"]);
		}
		if (
			("path" in rec || "literalString" in rec) &&
			Object.keys(rec).every((k) => k === "path" || k === "literalString")
		) {
			if (typeof rec.path === "string") return readStatePath(state, rec.path);
			if (typeof rec.literalString === "string") return rec.literalString;
		}
		if (isRecord(rec.$sheet)) {
			return evaluateCatalogSheetQuery(
				rec.$sheet as CatalogSheetAggregation["$sheet"],
				sources,
				sheetsBySource,
				state,
				nowMs,
			);
		}
	}
	return value;
}

/**
 * Normalize a Google A2UI (`v0.9` / `1.0`) adjacency-list payload
 * (`surfaceUpdate` / `updateComponents` + `dataModelUpdate`) into a validated
 * `CatalogSurfaceConfig`.
 */
export function normalizeA2uiToCatalogSurface(
	payload: unknown,
): CatalogSurfaceConfig {
	if (!isRecord(payload)) {
		throw new Error("A2UI payload must be an object");
	}
	const update = isRecord(payload.surfaceUpdate)
		? payload.surfaceUpdate
		: isRecord(payload.updateComponents)
			? payload.updateComponents
			: null;
	if (!update || !Array.isArray(update.components)) {
		return CatalogSurfaceConfigSchema.parse(payload);
	}

	const state: Record<string, JsonValue> = isRecord(payload.state)
		? { ...(payload.state as Record<string, JsonValue>) }
		: {};
	if (
		isRecord(payload.dataModelUpdate) &&
		Array.isArray(payload.dataModelUpdate.contents)
	) {
		for (const entry of payload.dataModelUpdate.contents) {
			if (!isRecord(entry) || typeof entry.key !== "string") continue;
			const val =
				entry.valueString ?? entry.valueNumber ?? entry.valueBoolean ?? null;
			state[entry.key] = val as JsonValue;
		}
	}

	const rawById = new Map<string, Record<string, unknown>>();
	for (const item of update.components) {
		if (isRecord(item) && typeof item.id === "string") {
			rawById.set(item.id, item);
		}
	}

	const textOf = (raw: unknown): string => {
		if (typeof raw === "string") {
			const target = rawById.get(raw);
			if (target) {
				if (typeof target.text === "string") return target.text;
				if (isRecord(target.component) && isRecord(target.component.Text)) {
					const inner = target.component.Text.text;
					if (isRecord(inner) && typeof inner.literalString === "string")
						return inner.literalString;
				}
			}
			return raw;
		}
		if (isRecord(raw) && typeof raw.literalString === "string")
			return raw.literalString;
		return "";
	};

	const childrenOf = (raw: unknown): string[] => {
		if (Array.isArray(raw))
			return raw.filter((id): id is string => typeof id === "string");
		if (isRecord(raw) && Array.isArray(raw.explicitList)) {
			return raw.explicitList.filter(
				(id): id is string => typeof id === "string",
			);
		}
		return [];
	};

	const elements: Record<string, CatalogElement> = {};
	for (const [id, comp] of rawById.entries()) {
		let kind = typeof comp.component === "string" ? comp.component : "";
		let props: Record<string, unknown> = comp;
		if (isRecord(comp.component)) {
			const [firstKey, firstProps] = Object.entries(comp.component)[0] ?? [];
			if (firstKey && isRecord(firstProps)) {
				kind = firstKey;
				props = firstProps;
			}
		}

		if (kind === "Card") {
			elements[id] = {
				type: "Card",
				...(typeof props.title === "string" ? { title: props.title } : {}),
				children:
					typeof props.child === "string"
						? [props.child]
						: childrenOf(props.children),
			};
		} else if (kind === "Column" || kind === "Row") {
			elements[id] = {
				type: "Stack",
				direction: kind === "Row" ? "horizontal" : "vertical",
				children: childrenOf(props.children),
			};
		} else if (kind === "Text") {
			const hint = props.usageHint;
			elements[id] = {
				type: "Text",
				text: (props.text ?? "") as CatalogDynamicValue,
				variant:
					hint === "h1"
						? "title"
						: hint === "h2" || hint === "h3"
							? "section"
							: hint === "caption"
								? "caption"
								: "body",
			};
		} else if (kind === "Button") {
			const label = textOf(props.label ?? props.child) || "Action";
			elements[id] = {
				type: "Button",
				label,
				variant: props.variant === "primary" ? "primary" : "secondary",
				action: { kind: "refresh" },
			};
		} else {
			elements[id] = {
				type: "Text",
				text: textOf(props.text) || kind,
			};
		}
	}

	const rootId =
		(isRecord(payload.beginRendering) &&
		typeof payload.beginRendering.root === "string"
			? payload.beginRendering.root
			: null) ??
		(Object.hasOwn(elements, "root")
			? "root"
			: (Object.keys(elements)[0] ?? "root"));

	return CatalogSurfaceConfigSchema.parse({
		version: 1,
		state,
		root: rootId,
		elements,
	});
}

/**
 * Graduate a declarative `CatalogSurfaceConfig` into clean, editable
 * `@tedix/gadget-ui` TSX source code (`json-render` "Export as Code" pattern).
 */
export function exportCatalogSurfaceToTsx(
	surface: CatalogSurfaceConfig,
): string {
	const used = new Set<string>(["Page"]);
	const renderNode = (id: string, indent: number): string => {
		const el = surface.elements[id];
		const pad = "\t".repeat(indent);
		if (!el) return `${pad}{null}`;
		switch (el.type) {
			case "Stack": {
				used.add("Stack");
				const kids = el.children
					.map((c) => renderNode(c, indent + 1))
					.join("\n");
				return `${pad}<Stack direction=${JSON.stringify(el.direction ?? "vertical")} gap=${JSON.stringify(el.gap ?? "md")}>\n${kids}\n${pad}</Stack>`;
			}
			case "Grid": {
				used.add("Grid");
				const kids = el.children
					.map((c) => renderNode(c, indent + 1))
					.join("\n");
				return `${pad}<Grid columns={${el.columns ?? 3}}>\n${kids}\n${pad}</Grid>`;
			}
			case "Card": {
				used.add("Card");
				const titleAttr = el.title ? ` title=${JSON.stringify(el.title)}` : "";
				const descAttr = el.description
					? ` subtitle=${JSON.stringify(el.description)}`
					: "";
				const kids = el.children
					.map((c) => renderNode(c, indent + 1))
					.join("\n");
				return `${pad}<Card${titleAttr}${descAttr}>\n${kids}\n${pad}</Card>`;
			}
			case "MetricGrid": {
				used.add("Grid");
				used.add("Metric");
				const tiles = el.metrics
					.map(
						(m) =>
							`${pad}\t<Metric label=${JSON.stringify(m.label)} value={String(resolve(${JSON.stringify(m.value)}) ?? "–")} />`,
					)
					.join("\n");
				return `${pad}<Grid columns={${el.columns ?? Math.min(4, Math.max(2, el.metrics.length))}}>\n${tiles}\n${pad}</Grid>`;
			}
			case "Chart": {
				used.add("Chart");
				return `${pad}<Chart label=${JSON.stringify(el.label)} type=${JSON.stringify(el.chartType ?? "line")} categories={resolve(${JSON.stringify(el.categories)})} series={${JSON.stringify(el.series)}} />`;
			}
			case "DataTable": {
				used.add("DataTable");
				return `${pad}<DataTable caption=${JSON.stringify(el.caption)} columns={${JSON.stringify(el.columns)}} rows={resolve(${JSON.stringify(el.data)}) ?? []} searchable={${Boolean(el.searchable)}} />`;
			}
			case "DateRangeFilter": {
				used.add("DateRangeFilter");
				return `${pad}<DateRangeFilter label=${JSON.stringify(el.label)} presets={${JSON.stringify((el.presets ?? []).map((p) => [p.value, p.label]))}} value={state[${JSON.stringify(el.statePath)}]} onChange={(next) => setState((s) => ({ ...s, [${JSON.stringify(el.statePath)}]: next }))} />`;
			}
			case "Tabs": {
				used.add("Tabs");
				const key = el.statePath ?? `tab_${id}`;
				const items = el.tabs.map((t) => [t.value, t.label]);
				const branches = el.tabs
					.map(
						(t) =>
							`${pad}\t{(state[${JSON.stringify(key)}] ?? ${JSON.stringify(el.defaultValue ?? el.tabs[0]!.value)}) === ${JSON.stringify(t.value)} ? (\n${renderNode(t.child, indent + 2)}\n${pad}\t) : null}`,
					)
					.join("\n");
				return `${pad}<Tabs id=${JSON.stringify(id)} label=${JSON.stringify(el.label)} items={${JSON.stringify(items)}} value={state[${JSON.stringify(key)}] ?? ${JSON.stringify(el.defaultValue ?? el.tabs[0]!.value)}} onChange={(v) => setState((s) => ({ ...s, [${JSON.stringify(key)}]: v }))} />\n${branches}`;
			}
			case "Text":
				return `${pad}<p>{String(resolve(${JSON.stringify(el.text)}) ?? "")}</p>`;
			case "Badge": {
				used.add("Badge");
				return `${pad}<Badge>{String(resolve(${JSON.stringify(el.text)}) ?? "")}</Badge>`;
			}
			default:
				return `${pad}<div data-element=${JSON.stringify(el.type)} />`;
		}
	};

	const jsxBody = renderNode(surface.root, 2);
	const imports = [...used].sort().join(", ");
	return [
		'import { useState } from "react";',
		'import { createRoot } from "react-dom/client";',
		`import { ${imports} } from "@tedix/gadget-ui";`,
		"",
		`const INITIAL_STATE = ${JSON.stringify(surface.state ?? {}, null, "\t")};`,
		"",
		"function AppView() {",
		"\tconst [state, setState] = useState<Record<string, any>>(INITIAL_STATE);",
		"\tconst resolve = (spec: any) => (spec && typeof spec === 'object' && '$state' in spec ? state[spec.$state.replace(/^\\//, '')] : spec);",
		"\treturn (",
		`\t\t<Page title=${JSON.stringify(surface.title ?? "")} subtitle=${JSON.stringify(surface.subtitle ?? "")}>`,
		jsxBody,
		"\t\t</Page>",
		"\t);",
		"}",
		"",
		'createRoot(document.getElementById("app")!).render(<AppView />);',
		"",
	].join("\n");
}
