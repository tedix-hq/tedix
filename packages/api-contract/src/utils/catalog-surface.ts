import type { JsonValue } from "../schemas/common";
import {
	CatalogSurfaceConfigSchema,
	type CatalogDynamicValue,
	type CatalogElement,
	type CatalogSheetAggregation,
	type CatalogSheetSource,
	type CatalogSurfaceConfig,
} from "../schemas/os-catalog-surface";
import type { OsOutputContent } from "@tedix/api-contract/schemas/os-output-content";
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

const DEFAULT_EXPORT_DATE_PRESETS: ReadonlyArray<readonly [string, string]> = [
	["all", "All"],
	["7d", "7d"],
	["30d", "30d"],
	["90d", "90d"],
];

/** Helpers the exported app always carries: nested state reads and writes. */
const EXPORT_STATE_HELPERS = String.raw`function readPath(state: Record<string, any>, path: string): any {
	let cursor: any = state;
	for (const part of path.replace(/^\/+/, "").split(/[/.]/).filter(Boolean)) {
		if (!cursor || typeof cursor !== "object" || !Object.hasOwn(cursor, part))
			return undefined;
		cursor = cursor[part];
	}
	return cursor;
}

function writePath(
	state: Record<string, any>,
	path: string,
	value: any,
): Record<string, any> {
	const parts = path.replace(/^\/+/, "").split(/[/.]/).filter(Boolean);
	if (!parts.length) return state;
	const next = structuredClone(state);
	let cursor: Record<string, any> = next;
	for (const part of parts.slice(0, -1)) {
		const child = cursor[part];
		if (!child || typeof child !== "object" || Array.isArray(child))
			cursor[part] = {};
		cursor = cursor[part];
	}
	cursor[parts[parts.length - 1]!] = value;
	return next;
}`;

/** Sheet reading and the `$sheet` queries, mirroring the Tedix OS renderer. */
const EXPORT_SHEET_HELPERS = String.raw`type Row = Record<string, any>;

function cellValue(cell: any): any {
	return cell && typeof cell === "object" ? (cell.value ?? cell.input ?? null) : (cell ?? null);
}

function gridRows(rows: any[], labels: string[]): Row[] {
	const generated = !labels.length || labels.every((h) => /^([A-Z]+|col_\d+)$/.test(h));
	const headers = generated
		? (rows[0] ?? []).map((cell: any, i: number) => String(cellValue(cell) ?? "").trim() || "col_" + (i + 1))
		: labels;
	return rows.slice(generated ? 1 : 0).flatMap((cells: any[]) => {
		const row: Row = {};
		let filled = false;
		headers.forEach((h: string, i: number) => {
			const v = cellValue(cells?.[i]);
			if (v !== null && v !== "") filled = true;
			row[h] = v;
		});
		return filled ? [row] : [];
	});
}

function readRows(content: any, sheetTitle?: string): Row[] {
	if (!content || content.kind !== "sheet") return [];
	const sheets: any[] = content.workbook?.sheets ?? [];
	const labelsOf = (sheet: any) =>
		(sheet.columns ?? []).map((c: any, i: number) => String(c?.label ?? "").trim() || "col_" + (i + 1));
	const named = sheetTitle
		? sheets.find((s) => String(s?.name ?? "").trim().toLowerCase() === sheetTitle.trim().toLowerCase())
		: null;
	if (named?.rows) return gridRows(named.rows, labelsOf(named));
	if (Array.isArray(content.columns) && Array.isArray(content.rows)) {
		const headers = content.columns.map((c: any, i: number) => String(c ?? "col_" + (i + 1)).trim());
		return content.rows.flatMap((cells: any[]) => {
			const row: Row = {};
			let filled = false;
			headers.forEach((h: string, i: number) => {
				const v = cells?.[i] ?? null;
				if (v !== null && v !== "") filled = true;
				row[h] = v;
			});
			return filled ? [row] : [];
		});
	}
	return sheets[0]?.rows ? gridRows(sheets[0].rows, labelsOf(sheets[0])) : [];
}

function dayOf(raw: any): number | null {
	const text = String(raw ?? "").trim();
	if (!text) return null;
	const iso = /^(\d{4}-\d{2}-\d{2})/.exec(text);
	const ms = Date.parse(iso ? iso[1] + "T00:00:00Z" : text);
	return Number.isFinite(ms) ? ms : null;
}

function inWindow(rows: Row[], dateColumn: string | undefined, filter: any): Row[] {
	const f = typeof filter === "string" ? { preset: filter } : (filter ?? {});
	const preset = f.preset ?? "all";
	if (!dateColumn || preset === "all") return rows;
	const day = 86_400_000;
	const now = new Date();
	const today = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate());
	const back: Record<string, number> = { "7d": 6, this_week: 6, "30d": 29, this_month: 29, "90d": 89 };
	let min: number | null = preset in back ? today - back[preset]! * day : null;
	let max: number | null = null;
	if (preset === "range") {
		min = f.from ? dayOf(f.from) : null;
		const to = f.to ? dayOf(f.to) : null;
		max = to === null ? null : to + day - 1;
	}
	if (min === null && max === null) return rows;
	return rows.filter((row) => {
		const ts = dayOf(row[dateColumn]);
		return ts !== null && (min === null || ts >= min) && (max === null || ts <= max);
	});
}

function num(v: any): number {
	const n = typeof v === "string" ? Number(v.replace(/,/g, "").trim()) : v;
	return typeof n === "number" && Number.isFinite(n) ? n : 0;
}

function runSheet(spec: any, state: Row, sheets: Record<string, Row[]>): any {
	const source = DATA_SOURCES[spec.source];
	const filter = spec.dateFilterPath ? readPath(state, spec.dateFilterPath) : undefined;
	const rows = inWindow(sheets[spec.source] ?? [], source?.dateColumn, filter);
	switch (spec.op) {
		case "rows":
			return spec.limit ? rows.slice(0, spec.limit) : rows;
		case "count":
			return rows.length;
		case "sum":
			return spec.column ? rows.reduce((acc, row) => acc + num(row[spec.column]), 0) : 0;
		case "avg": {
			if (!spec.column || !rows.length) return 0;
			const sum = rows.reduce((acc, row) => acc + num(row[spec.column]), 0);
			return Math.round((sum / rows.length) * 10) / 10;
		}
		case "latest": {
			const last = rows.at(-1);
			if (!last) return "–";
			return spec.column ? (last[spec.column] ?? "–") : last;
		}
		case "groupBy": {
			if (!spec.groupBy) return [];
			const totals = new Map<string, number>();
			for (const row of rows) {
				const group = String(row[spec.groupBy] ?? "").trim();
				if (group) totals.set(group, (totals.get(group) ?? 0) + (spec.column ? num(row[spec.column]) : 1));
			}
			return [...totals].sort((a, b) => b[1] - a[1]).slice(0, spec.limit ?? 10);
		}
		case "series": {
			const key = spec.groupBy ?? source?.dateColumn;
			if (!key) return [];
			const buckets = new Map<string, number>();
			for (const row of rows) {
				const raw = String(row[key] ?? "").trim();
				if (!raw) continue;
				const label = /^\d{4}-\d{2}-\d{2}/.test(raw) ? raw.slice(0, 10) : raw;
				buckets.set(label, (buckets.get(label) ?? 0) + (spec.column ? num(row[spec.column]) : 1));
			}
			const sorted = [...buckets].sort((a, b) => a[0].localeCompare(b[0]));
			return spec.column === "__categories__" ? sorted.map(([k]) => k) : sorted.map(([, v]) => v);
		}
	}
	return undefined;
}`;

const EXPORT_VALUE_HELPERS: Record<string, string> = {
	text: `function text(value: any): string {
	return value == null ? "" : String(value);
}`,
	formatValue: `function formatValue(value: any): string {
	return typeof value === "number" ? value.toLocaleString() : String(value ?? "–");
}`,
	toList: `function toList(value: any): any[] {
	return Array.isArray(value) ? value : [];
}`,
	toNumbers: `function toNumbers(value: any): number[] {
	return toList(value).map((v) => (typeof v === "number" ? v : Number(v) || 0));
}`,
	toRows: `function toRows(value: any): Array<Record<string, any>> {
	return toList(value).filter((row) => row && typeof row === "object" && !Array.isArray(row));
}`,
	toEntries: `function toEntries(value: any): Array<[string, number]> {
	return toList(value).flatMap((entry): Array<[string, number]> => {
		if (Array.isArray(entry) && entry.length >= 2)
			return [[text(entry[0]), Number(entry[1]) || 0]];
		if (entry && typeof entry === "object")
			return [[text(entry.label ?? entry.name), Number(entry.value ?? entry.count) || 0]];
		return [];
	});
}`,
};

/** Which value helpers each helper calls, so imports stay minimal. */
const EXPORT_HELPER_DEPS: Record<string, readonly string[]> = {
	toNumbers: ["toList"],
	toRows: ["toList"],
	toEntries: ["toList", "text"],
};

function isCatalogBinding(value: unknown): boolean {
	if (!isRecord(value)) return false;
	if ("$state" in value || "@path" in value || "$sheet" in value) return true;
	const keys = Object.keys(value);
	return (
		keys.length > 0 &&
		keys.every((key) => key === "path" || key === "literalString")
	);
}

/**
 * Graduate a declarative `CatalogSurfaceConfig` into a complete, editable
 * runtime-app `client.tsx` built on `@tedix/gadget-ui` (`json-render`'s
 * "Export as Code" pattern). The result keeps the surface's state bindings,
 * actions and `$sheet` queries: bound sheets load through `outputs.read`, so
 * the app's manifest must grant that operation on each data-source slot.
 */
export function exportCatalogSurfaceToTsx(
	surface: CatalogSurfaceConfig,
): string {
	const used = new Set<string>(["Page"]);
	const helpers = new Set<string>();
	const sources = Object.entries(surface.dataSources ?? {});
	const hasSources = sources.length > 0;
	const lit = (value: unknown) => JSON.stringify(value ?? null);
	const attr = (name: string, value: unknown) =>
		value === undefined ? "" : ` ${name}={${lit(value)}}`;
	const need = (...names: string[]) => {
		for (const name of names) {
			helpers.add(name);
			for (const dep of EXPORT_HELPER_DEPS[name] ?? []) helpers.add(dep);
		}
	};
	const expr = (value: unknown) =>
		isCatalogBinding(value) ? `resolve(${lit(value)})` : lit(value);
	const textExpr = (value: unknown) => {
		if (isCatalogBinding(value)) {
			need("text");
			return `text(resolve(${lit(value)}))`;
		}
		return lit(value == null ? "" : String(value));
	};
	const statePath = (path: string) => `readPath(state, ${lit(path)})`;
	const setter = (path: string, arg: string) =>
		`(${arg}: any) => set(${lit(path)}, ${arg})`;
	const tuples = (items: ReadonlyArray<{ value: string; label: string }>) =>
		items.map((item) => [item.value, item.label] as const);

	const children = (ids: readonly string[], indent: number, depth: number) =>
		ids.map((child) => renderNode(child, indent, depth + 1)).join("\n");

	const renderNode = (id: string, indent: number, depth: number): string => {
		const pad = "\t".repeat(indent);
		const el = surface.elements[id];
		if (!el || depth > 16) return `${pad}{null}`;
		switch (el.type) {
			case "Stack":
				used.add("Stack");
				return `${pad}<Stack${attr("direction", el.direction ?? "vertical")}${attr("gap", el.gap ?? "md")}>\n${children(el.children, indent + 1, depth)}\n${pad}</Stack>`;
			case "Grid":
				used.add("Grid");
				return `${pad}<Grid columns={${el.columns ?? 3}}>\n${children(el.children, indent + 1, depth)}\n${pad}</Grid>`;
			case "Card": {
				used.add("Card");
				const actions = el.actions?.length
					? ` actions={\n${pad}\t<>\n${children(el.actions, indent + 2, depth)}\n${pad}\t</>\n${pad}}`
					: "";
				return `${pad}<Card${attr("title", el.title)}${attr("subtitle", el.description)}${actions}>\n${children(el.children, indent + 1, depth)}\n${pad}</Card>`;
			}
			case "Tabs": {
				used.add("Tabs");
				const path = el.statePath ?? `/tabs/${id}`;
				const fallback = el.defaultValue ?? el.tabs[0]!.value;
				const current = `(${statePath(path)} ?? ${lit(fallback)})`;
				const branches = el.tabs
					.map(
						(tab) =>
							`${pad}\t{${current} === ${lit(tab.value)} ? (\n${renderNode(tab.child, indent + 2, depth + 1)}\n${pad}\t) : null}`,
					)
					.join("\n");
				return `${pad}<>\n${pad}\t<Tabs${attr("id", id)}${attr("label", el.label)}${attr("items", tuples(el.tabs))} value={${current}} onChange={${setter(path, "next")}} />\n${branches}\n${pad}</>`;
			}
			case "Separator":
				return `${pad}<hr />`;
			case "DateRangeFilter": {
				used.add("DateRangeFilter");
				const presets = el.presets
					? tuples(el.presets)
					: DEFAULT_EXPORT_DATE_PRESETS;
				return `${pad}<DateRangeFilter${attr("label", el.label)}${attr("presets", presets)}${el.allowCustomRange ? " allowRange" : ""} value={${statePath(el.statePath)} ?? { preset: ${lit(presets[0]![0])} }} onChange={${setter(el.statePath, "next")}} />`;
			}
			case "SegmentedControl":
				used.add("SegmentedControl");
				return `${pad}<SegmentedControl${attr("label", el.label)}${attr("items", tuples(el.options))} value={String(${statePath(el.statePath)} ?? ${lit(el.options[0]!.value)})} onChange={${setter(el.statePath, "next")}} />`;
			case "Select":
				used.add("Select");
				return `${pad}<Select${attr("label", el.label)}${attr("options", tuples(el.options))} value={String(${statePath(el.statePath)} ?? ${lit(el.options[0]!.value)})} onChange={${setter(el.statePath, "next")}} />`;
			case "SearchInput":
				used.add("Input");
				return `${pad}<Input type="search"${attr("label", el.placeholder ?? "Search")}${attr("placeholder", el.placeholder ?? "Search…")} value={String(${statePath(el.statePath)} ?? "")} onInput={${setter(el.statePath, "next")}} />`;
			case "Button": {
				used.add("Button");
				const variant =
					el.variant === "primary"
						? "primary"
						: el.variant === "ghost"
							? "quiet"
							: undefined;
				const action = el.action;
				const onClick =
					action.kind === "setState"
						? `() => set(${lit(action.path)}, ${lit(action.value)})`
						: action.kind === "openLink"
							? `() => window.open(${lit(action.url)}, "_blank", "noopener,noreferrer")`
							: action.kind === "askAgent"
								? `() => void (window as any).tedix.call("agent.ask", { text: ${lit(action.prompt)} })`
								: hasSources
									? "() => void load()"
									: null;
				return `${pad}<Button${attr("variant", variant)}${onClick ? ` onClick={${onClick}}` : ""}>{${lit(el.label)}}</Button>`;
			}
			case "MetricGrid": {
				used.add("Grid");
				used.add("Metric");
				need("formatValue");
				const columns =
					el.columns ?? Math.min(4, Math.max(2, el.metrics.length));
				const tiles = el.metrics
					.map((metric) => {
						const note = metric.badge ?? metric.description;
						const delta =
							note === undefined ? "" : ` delta={${textExpr(note)}}`;
						return `${pad}\t<Metric${attr("label", metric.label)} value={formatValue(${expr(metric.value)})}${delta} />`;
					})
					.join("\n");
				return `${pad}<Grid columns={${columns}}>\n${tiles}\n${pad}</Grid>`;
			}
			case "Chart": {
				used.add("Chart");
				need("toList", "toNumbers", "text");
				const series = el.series
					.map(
						(s) =>
							`${pad}\t\t{ name: ${lit(s.name)},${s.type ? ` type: ${lit(s.type)},` : ""}${s.tone ? ` tone: ${s.tone},` : ""} values: toNumbers(${expr(s.values)}) },`,
					)
					.join("\n");
				return `${pad}<Chart\n${pad}\tlabel={${lit(el.label)}}\n${pad}\ttype={${lit(el.chartType ?? "line")}}${el.height ? `\n${pad}\theight={${el.height}}` : ""}\n${pad}\tcategories={toList(${expr(el.categories)}).map(text)}\n${pad}\tseries={[\n${series}\n${pad}\t]}\n${pad}/>`;
			}
			case "HorizontalBars":
				used.add("HorizontalBars");
				need("toEntries");
				return `${pad}<HorizontalBars${attr("label", el.label)} entries={toEntries(${expr(el.items)})} />`;
			case "DataTable": {
				used.add("DataTable");
				need("toRows", "text");
				const columns = el.columns
					.map((col) => {
						const key = lit(col.key);
						const parts = [`key: ${key}`, `label: ${lit(col.label)}`];
						if (col.align === "end") parts.push("end: true");
						const row = "(row: Record<string, any>) =>";
						if (col.format === "badge") {
							used.add("Badge");
							parts.push(
								`render: ${row} (row[${key}] ? <Badge>{text(row[${key}])}</Badge> : "")`,
							);
						} else if (col.format === "number") {
							need("formatValue");
							parts.push(`render: ${row} formatValue(row[${key}])`);
						} else if (col.format === "link") {
							parts.push(
								`render: ${row} (/^https:\\/\\//i.test(text(row[${key}])) ? <a href={text(row[${key}])} target="_blank" rel="noreferrer">Open link</a> : text(row[${key}]))`,
							);
						}
						return `${pad}\t\t{ ${parts.join(", ")} },`;
					})
					.join("\n");
				const empty = el.emptyTitle ?? el.emptyDescription;
				return `${pad}<DataTable\n${pad}\tcaption={${lit(el.caption)}}\n${pad}\trows={toRows(${expr(el.data)})}\n${pad}\tcolumns={[\n${columns}\n${pad}\t]}${el.searchable ? `\n${pad}\tsearchable` : ""}${el.searchPlaceholder ? `\n${pad}\tsearchPlaceholder={${lit(el.searchPlaceholder)}}` : ""}${el.pageSize ? `\n${pad}\tpageSize={${el.pageSize}}` : ""}${empty ? `\n${pad}\tempty={${lit(empty)}}` : ""}\n${pad}/>`;
			}
			case "Text": {
				const value = `{${textExpr(el.text)}}`;
				const variant = el.variant ?? "body";
				if (variant === "title") return `${pad}<h1>${value}</h1>`;
				if (variant === "section") return `${pad}<h2>${value}</h2>`;
				if (variant === "caption")
					return `${pad}<small className="tx-muted">${value}</small>`;
				if (variant === "label")
					return `${pad}<span className="tx-muted">${value}</span>`;
				return `${pad}<p>${value}</p>`;
			}
			case "Badge":
				used.add("Badge");
				return `${pad}<Badge${attr("tone", el.variant === "primary" ? "accent" : undefined)}>{${textExpr(el.text)}}</Badge>`;
			case "Alert":
				used.add("Alert");
				return `${pad}<Alert>\n${pad}\t<strong>{${lit(el.title)}}</strong>${el.description ? `\n${pad}\t{" "}\n${pad}\t{${lit(el.description)}}` : ""}\n${pad}</Alert>`;
			case "EmptyState":
				used.add("EmptyState");
				return `${pad}<EmptyState${attr("title", el.title)}${attr("body", el.description)} />`;
			case "SandboxSlot":
				used.add("Card");
				used.add("EmptyState");
				return `${pad}<Card${attr("title", el.title)}>\n${pad}\t<EmptyState title={"Custom panel"} body={"This panel ran its own client code. Move that code into this app as a component."} />\n${pad}</Card>`;
		}
	};

	if (hasSources) used.add("Alert");
	const jsxBody = renderNode(surface.root, 3, 0);
	const imports = [...used].sort();
	const valueHelpers = Object.keys(EXPORT_VALUE_HELPERS)
		.filter((name) => helpers.has(name))
		.map((name) => EXPORT_VALUE_HELPERS[name]!);
	const slots = sources.map(([, source]) => source.slot).join(", ");

	return [
		`import { ${hasSources ? "useEffect, useState" : "useState"} } from "react";`,
		'import { createRoot } from "react-dom/client";',
		`import {\n${imports.map((name) => `\t${name},`).join("\n")}\n} from "@tedix/gadget-ui";`,
		"",
		`// Exported from the declarative ${lit(surface.title ?? "catalog")} surface. Edit freely.`,
		...(hasSources
			? [`// manifest.json must grant outputs.read on these slots: ${slots}.`]
			: []),
		"",
		`const INITIAL_STATE: Record<string, any> = ${JSON.stringify(surface.state ?? {}, null, "\t")};`,
		...(hasSources
			? [
					"",
					`const DATA_SOURCES: Record<string, { slot: string; sheetTitle?: string; dateColumn?: string }> = ${JSON.stringify(surface.dataSources, null, "\t")};`,
				]
			: []),
		"",
		EXPORT_STATE_HELPERS,
		...(hasSources ? ["", EXPORT_SHEET_HELPERS] : []),
		"",
		"function resolveValue(",
		"\tspec: any,",
		"\tstate: Record<string, any>,",
		...(hasSources ? ["\tsheets: Record<string, Row[]>,"] : []),
		"): any {",
		'\tif (!spec || typeof spec !== "object" || Array.isArray(spec)) return spec;',
		'\tif (typeof spec.$state === "string") return readPath(state, spec.$state);',
		'\tif (typeof spec["@path"] === "string") return readPath(state, spec["@path"]);',
		"\tconst keys = Object.keys(spec);",
		'\tif (keys.length && keys.every((key) => key === "path" || key === "literalString"))',
		'\t\treturn typeof spec.path === "string" ? readPath(state, spec.path) : spec.literalString;',
		...(hasSources
			? [
					'\tif (spec.$sheet && typeof spec.$sheet === "object")',
					"\t\treturn runSheet(spec.$sheet, state, sheets);",
				]
			: []),
		"\treturn spec;",
		"}",
		...(valueHelpers.length ? ["", valueHelpers.join("\n\n")] : []),
		"",
		"function AppView() {",
		"\tconst [state, setState] = useState<Record<string, any>>(INITIAL_STATE);",
		...(hasSources
			? [
					"\tconst [sheets, setSheets] = useState<Record<string, Row[]>>({});",
					'\tconst [error, setError] = useState("");',
					"\tconst load = async () => {",
					'\t\tsetError("");',
					"\t\ttry {",
					"\t\t\tconst entries = await Promise.all(",
					"\t\t\t\tObject.entries(DATA_SOURCES).map(async ([key, source]) => {",
					'\t\t\t\t\tconst content = await (window as any).tedix.call("outputs.read", { slot: source.slot });',
					"\t\t\t\t\treturn [key, readRows(content, source.sheetTitle)] as const;",
					"\t\t\t\t}),",
					"\t\t\t);",
					"\t\t\tsetSheets(Object.fromEntries(entries));",
					"\t\t} catch (err: any) {",
					'\t\t\tsetError(err?.message ?? "Could not read the sheets.");',
					"\t\t}",
					"\t};",
					"\tuseEffect(() => {",
					"\t\tvoid load();",
					"\t}, []);",
					"\tconst resolve = (spec: any) => resolveValue(spec, state, sheets);",
				]
			: ["\tconst resolve = (spec: any) => resolveValue(spec, state);"]),
		"\tconst set = (path: string, value: any) =>",
		"\t\tsetState((current) => writePath(current, path, value));",
		"\treturn (",
		`\t\t<Page${attr("title", surface.title)}${attr("subtitle", surface.subtitle)}>`,
		...(hasSources ? ["\t\t\t{error ? <Alert>{error}</Alert> : null}"] : []),
		jsxBody,
		"\t\t</Page>",
		"\t);",
		"}",
		"",
		'createRoot(document.getElementById("app")!).render(<AppView />);',
		"",
	].join("\n");
}
