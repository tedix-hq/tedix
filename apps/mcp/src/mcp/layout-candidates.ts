import type { TableCandidate } from "./codemode-ui-normalize";
import { recordArrayFrom } from "./codemode-ui-records";
import { asRecord } from "@tedix/api-contract/utils/is-record";

export function findPrimaryTableCandidate(
	data: Record<string, unknown>,
): TableCandidate | null {
	const preferred = [
		"items",
		"results",
		"products",
		"listings",
		"deployments",
		"providers",
		"sources",
		"checks",
		"findings",
		"apps",
		"namespaces",
		"workflows",
		"tasks",
		"events",
		"tools",
		"rows",
		"records",
		"list",
		"data",
	];
	for (const key of preferred) {
		const direct = recordArrayFrom(data[key]);
		if (direct) return { path: `/${key}`, rows: direct };
	}
	return findRecordArray(data);
}

export function findRecordArray(
	value: unknown,
	path: string[] = [],
	depth = 0,
): TableCandidate | null {
	if (depth > 3) return null;
	const rows = recordArrayFrom(value);
	if (rows) return { path: `/${path.join("/")}`, rows };
	const record = asRecord(value);
	if (!record) return null;
	for (const [key, nested] of Object.entries(record)) {
		if (isNonTableArrayKey(key)) continue;
		const candidate = findRecordArray(nested, [...path, key], depth + 1);
		if (candidate) return candidate;
	}
	return null;
}

export function findTimelineCandidate(
	data: Record<string, unknown>,
	primaryTable: TableCandidate | null,
): TableCandidate | null {
	const preferred = [
		"timeline",
		"events",
		"activity",
		"history",
		"steps",
		"logs",
		"evidence",
		"runs",
	];
	for (const key of preferred) {
		const rows = recordArrayFrom(data[key]);
		if (rows && isTimelineCandidate(rows)) {
			return { path: `/${key}`, rows };
		}
	}
	if (primaryTable && isTimelineCandidate(primaryTable.rows))
		return primaryTable;
	return null;
}

export function isNonTableArrayKey(key: string): boolean {
	return /^(stats|metrics|kpis|summaryStats|tableStats|comparisonItems|timelineItems|barItems|chartData)$/i.test(
		key,
	);
}

export function isComparisonCandidate(
	rows: Record<string, unknown>[],
): boolean {
	return rows.some((row) => {
		const keys = Object.keys(row).map((key) => key.toLowerCase());
		const hasName =
			keys.some((key) =>
				/^(title|name|product|productname|model|label)$/.test(key),
			) || typeof row.id === "string";
		const hasCommerceSignal = keys.some((key) =>
			/(price|offer|merchant|seller|rating|image|thumbnail|url|link|shop|store)/.test(
				key,
			),
		);
		return hasName && hasCommerceSignal;
	});
}

export function isTimelineCandidate(rows: Record<string, unknown>[]): boolean {
	return rows.some((row) => {
		const keys = Object.keys(row).map((key) => key.toLowerCase());
		const hasState = keys.some((key) =>
			/(status|state|stage|phase|step|result|outcome)/.test(key),
		);
		const hasTime = keys.some((key) =>
			/(date|time|timestamp|created|updated|started|finished|completed|scheduled)/.test(
				key,
			),
		);
		const hasEventSignal = keys.some((key) =>
			/(event|message|description|reason|step|tool|operation)/.test(key),
		);
		return hasTime || (hasState && hasEventSignal);
	});
}
