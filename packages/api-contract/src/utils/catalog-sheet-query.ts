import type {
	CatalogDynamicValue,
	CatalogSheetAggregation,
	CatalogSheetSource,
} from "../schemas/os-catalog-surface";
import type { ProjectedSheetRow } from "./catalog-sheet-rows";
import { readStatePath } from "./catalog-surface";
import { isRecord } from "./is-record";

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
	} else if (preset === "this_month") {
		minMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), 1);
		maxMs = Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1) - 1;
	} else if (preset === "30d") {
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
