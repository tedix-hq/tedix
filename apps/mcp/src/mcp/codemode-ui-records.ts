import { isRecord } from "@tedix/api-contract/utils/is-record";

export function recordFrom(value: unknown): Record<string, unknown> | null {
	return isRecord(value) ? value : null;
}

export function humanizeSlug(slug: string): string {
	return slug
		.replace(/([a-z0-9])([A-Z])/g, "$1 $2")
		.split(/[-_]+/)
		.filter(Boolean)
		.map((part) => part.charAt(0).toUpperCase() + part.slice(1))
		.join(" ");
}

export function recordArrayFrom(
	value: unknown,
): Record<string, unknown>[] | null {
	if (!Array.isArray(value)) return null;
	const rows = value.filter(recordFrom);
	return rows.length > 0 ? rows : null;
}

export function normalizeStatItem(
	stat: Record<string, unknown>,
): Record<string, unknown> | null {
	const label = firstString(stat, ["label", "name", "title", "key"]);
	const value = stat.value ?? stat.count ?? stat.total ?? stat.amount;
	if (!label || !isUiScalar(value)) return null;
	return {
		label,
		value: typeof value === "boolean" ? String(value) : value,
		...(firstString(stat, ["unit"])
			? { unit: firstString(stat, ["unit"]) }
			: {}),
		...(firstString(stat, ["description", "summary"])
			? { description: firstString(stat, ["description", "summary"]) }
			: {}),
		format: inferStatFormat(label, value),
		tone: inferStatTone(label),
	};
}

export function selectTableColumns(
	rows: Record<string, unknown>[],
): Array<{ field: string; header: string; format: string; sortable: boolean }> {
	const keys = Array.from(
		new Set(
			rows
				.flatMap((row) => Object.keys(row))
				.filter((key) => rows.some((row) => isUiScalar(row[key]))),
		),
	);
	return keys.slice(0, 6).map((key) => ({
		field: key,
		header: humanizeSlug(key),
		format: inferColumnFormat(key, rows),
		sortable: true,
	}));
}

function inferColumnFormat(
	key: string,
	rows: Record<string, unknown>[],
): "badge" | "date" | "number" | "text" {
	const lowerKey = key.toLowerCase();
	if (/(status|state|stage|type|priority|severity|enabled)/.test(lowerKey)) {
		return "badge";
	}
	if (/(date|time|created|updated|timestamp)/.test(lowerKey)) return "date";
	if (rows.some((row) => typeof row[key] === "number")) return "number";
	return "text";
}

export function isUiScalar(
	value: unknown,
): value is string | number | boolean | null {
	return (
		value === null ||
		typeof value === "string" ||
		typeof value === "number" ||
		typeof value === "boolean"
	);
}

export function stringifyUiScalar(
	value: string | number | boolean | null,
): string {
	if (value === null) return "—";
	return String(value);
}

export function firstString(
	record: Record<string, unknown>,
	keys: string[],
): string | undefined {
	for (const key of keys) {
		const value = record[key];
		if (typeof value === "string" && value.trim()) return value.trim();
	}
	return undefined;
}

export function isNumericString(value: unknown): value is string {
	return typeof value === "string" && parseNumericString(value) !== null;
}

export function parseNumericString(value: string): number | null {
	const stripped = value.replace(/[^\d,.-]/g, "");
	const lastComma = stripped.lastIndexOf(",");
	const lastPeriod = stripped.lastIndexOf(".");
	let normalized: string;
	if (lastComma === -1 || lastPeriod === -1) {
		normalized = stripped.replace(/,(?=\d{3}\b)/g, "").replace(",", ".");
	} else if (lastComma > lastPeriod) {
		normalized = stripped.replaceAll(".", "").replace(",", ".");
	} else {
		normalized = stripped.replaceAll(",", "");
	}
	if (!normalized) return null;
	const parsed = Number(normalized);
	return Number.isFinite(parsed) ? parsed : null;
}

export function normalizeTimelineStatus(value: string | undefined): string {
	const normalized = value?.toLowerCase().replace(/[\s_-]+/g, "") ?? "";
	if (
		/^(ok|done|success|succeeded|complete|completed|passed|healthy|published)$/.test(
			normalized,
		)
	) {
		return "completed";
	}
	if (
		/^(active|current|running|processing|inprogress|live)$/.test(normalized)
	) {
		return "current";
	}
	if (/^(pending|queued|waiting|scheduled|todo|draft)$/.test(normalized)) {
		return "pending";
	}
	if (/^(warn|warning|degraded|partial)$/.test(normalized)) {
		return "warning";
	}
	if (
		/^(error|failed|failure|blocked|unhealthy|rejected)$/.test(normalized) ||
		normalized.includes("blocked")
	) {
		return "error";
	}
	return "info";
}

export function inferStatFormat(key: string, value: unknown): string {
	const lower = key.toLowerCase();
	if (/(rate|ratio|percent|percentage)/.test(lower)) return "percent";
	if (
		/(price|amount|revenue|cost|spend)/.test(lower) &&
		typeof value === "number"
	) {
		return "currency";
	}
	return typeof value === "number" || isNumericString(value)
		? "number"
		: "text";
}

export function inferStatTone(key: string): string {
	const lower = key.toLowerCase();
	if (
		/(success|passed|healthy|complete|completed|active|published)/.test(lower)
	) {
		return "success";
	}
	if (/(warn|warning|pending|queued|waiting)/.test(lower)) return "warning";
	if (/(error|failed|failure|blocked|unhealthy|rejected)/.test(lower)) {
		return "danger";
	}
	return "default";
}

export function statusBadgeVariant(value: string): string {
	const normalized = normalizeTimelineStatus(value);
	if (normalized === "completed") return "success";
	if (normalized === "warning" || normalized === "pending") return "warning";
	if (normalized === "error") return "destructive";
	return "secondary";
}

export function statusTone(value: string): string {
	const normalized = normalizeTimelineStatus(value);
	if (normalized === "completed") return "success";
	if (normalized === "warning" || normalized === "pending") return "warning";
	if (normalized === "error") return "danger";
	if (normalized === "info" || normalized === "current") return "info";
	return "default";
}

export function optionalString(value: unknown): string | undefined {
	const trimmed = typeof value === "string" ? value.trim() : "";
	return trimmed ? trimmed : undefined;
}
