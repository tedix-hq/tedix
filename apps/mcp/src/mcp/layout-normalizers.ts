import {
	findLabelKey,
	findRankingMetricKey,
	findStatusKey,
} from "./codemode-ui-charts";
import type { TableCandidate } from "./codemode-ui-normalize";
import {
	normalizeOffers,
	normalizePrice,
	normalizeRating,
	normalizeSeller,
} from "./codemode-ui-offers";
import {
	firstString,
	humanizeSlug,
	inferStatFormat,
	inferStatTone,
	isNumericString,
	normalizeStatItem,
	normalizeTimelineStatus,
	parseNumericString,
	recordArrayFrom,
	statusBadgeVariant,
	statusTone,
	stringifyUiScalar,
} from "./codemode-ui-records";

export function normalizeComparisonItem(
	row: Record<string, unknown>,
	index: number,
): Record<string, unknown> {
	const title =
		firstString(row, [
			"title",
			"name",
			"productName",
			"product",
			"model",
			"label",
			"id",
		]) ?? `Result ${index + 1}`;
	const subtitle =
		firstString(row, [
			"subtitle",
			"merchant",
			"merchantName",
			"seller",
			"sellerName",
			"brand",
			"source",
		]) ?? comparisonSubtitleFromRow(row);
	const image = firstString(row, [
		"image",
		"imageUrl",
		"image_url",
		"thumbnail",
		"thumbnailUrl",
		"thumbnail_url",
	]);
	const url = firstString(row, [
		"url",
		"link",
		"href",
		"productUrl",
		"product_url",
	]);
	const price = normalizePrice(row);
	const rating = normalizeRating(row);
	const offers = normalizeOffers(row);
	const seller = normalizeSeller(row);
	return {
		id: firstString(row, ["id", "sku", "asin", "slug"]) ?? `item-${index + 1}`,
		title,
		...(subtitle ? { subtitle } : {}),
		...(firstString(row, ["description", "summary"])
			? {
					description: firstString(row, ["description", "summary"]),
				}
			: {}),
		...(image ? { image } : {}),
		...(url ? { url } : {}),
		...(price ? { price } : {}),
		...(rating ? { rating } : {}),
		...(offers.length > 0 ? { offers, offerCount: offers.length } : {}),
		...(seller ? { seller } : {}),
		metadata: row,
	};
}

export function comparisonSubtitleFromRow(
	row: Record<string, unknown>,
): string | undefined {
	const parts = [
		firstString(row, ["chip", "cpu", "processor"]),
		firstString(row, ["memory", "ram"]),
		firstString(row, ["storage", "ssd", "disk"]),
		firstString(row, ["color", "colour"]),
		firstString(row, ["keyboard", "layout"]),
	].filter((part): part is string => Boolean(part));
	if (parts.length === 0) return undefined;
	return parts.slice(0, 4).join(" · ");
}

export function normalizeTimelineItem(
	row: Record<string, unknown>,
	index: number,
): Record<string, unknown> {
	const rawStatus = firstString(row, [
		"status",
		"state",
		"stage",
		"phase",
		"result",
		"outcome",
	]);
	const status = normalizeTimelineStatus(rawStatus);
	const title =
		firstString(row, ["title", "name", "label", "id", "tool", "step"]) ??
		`Event ${index + 1}`;
	const description = firstString(row, [
		"description",
		"message",
		"summary",
		"error",
		"reason",
	]);
	const timestamp = firstString(row, [
		"timestamp",
		"createdAt",
		"updatedAt",
		"startedAt",
		"finishedAt",
		"completedAt",
		"date",
		"time",
	]);
	return {
		title,
		...(description ? { description } : {}),
		...(timestamp ? { timestamp } : {}),
		status,
		...(rawStatus ? { statusLabel: humanizeSlug(rawStatus) } : {}),
		metadata: row,
	};
}

export function extractStatItems(
	data: Record<string, unknown>,
): Array<Record<string, unknown>> {
	const direct = recordArrayFrom(data.stats);
	if (direct) {
		return direct
			.map((stat) => normalizeStatItem(stat))
			.filter((stat): stat is Record<string, unknown> => Boolean(stat));
	}
	return Object.entries(data)
		.filter(([, value]) => typeof value === "number" || isNumericString(value))
		.map(([key, value]) => ({
			label: humanizeSlug(key),
			value: typeof value === "number" ? value : String(value),
			format: inferStatFormat(key, value),
			tone: inferStatTone(key),
		}));
}

export function extractDashboardStats(
	data: Record<string, unknown>,
	table: TableCandidate | null,
): Array<Record<string, unknown>> {
	const explicit = extractStatItems(data);
	if (explicit.length >= 2) return explicit;
	if (!table) return explicit;
	const derived = deriveTableStats(table.rows);
	return derived.length >= 2 ? derived : explicit;
}

export function shouldUseDashboardLayout(
	data: Record<string, unknown>,
	table: TableCandidate,
	stats: Array<Record<string, unknown>>,
	timeline: TableCandidate | null,
): boolean {
	if (timeline && timeline.path !== table.path) return true;
	if (recordArrayFrom(data.stats) && stats.length >= 2) return true;
	if (stats.length >= 2 && findStatusKey(table.rows)) return true;
	return false;
}

export function deriveTableStats(
	rows: Record<string, unknown>[],
): Array<Record<string, unknown>> {
	const statusKey = findStatusKey(rows);
	if (!statusKey)
		return rows.length > 1 ? [{ label: "Total", value: rows.length }] : [];
	const counts = new Map<string, number>();
	for (const row of rows) {
		const value = row[statusKey];
		const label =
			typeof value === "string" && value.trim()
				? value.trim()
				: typeof value === "boolean"
					? String(value)
					: value === null || value === undefined
						? "Unknown"
						: String(value);
		counts.set(label, (counts.get(label) ?? 0) + 1);
	}
	return [
		{ label: "Total", value: rows.length, tone: "default", format: "number" },
		...Array.from(counts.entries())
			.sort(([, a], [, b]) => b - a)
			.slice(0, 7)
			.map(([label, value]) => ({
				label: humanizeSlug(label),
				value,
				format: "number",
				tone: statusTone(label),
				badge: label,
				badgeVariant: statusBadgeVariant(label),
			})),
	];
}

export function buildBarListItems(
	rows: Record<string, unknown>[],
): Array<Record<string, unknown>> {
	const labelKey = findLabelKey(rows);
	const metricKey = findRankingMetricKey(rows);
	if (!labelKey || !metricKey) return [];
	return rows
		.flatMap((row) => {
			const label = row[labelKey];
			const value = row[metricKey];
			const numeric =
				typeof value === "number"
					? value
					: typeof value === "string"
						? parseNumericString(value)
						: null;
			if (typeof label !== "string" || !label.trim() || numeric === null) {
				return [];
			}
			return [
				{
					label: label.trim(),
					value: numeric,
					valueLabel: stringifyUiScalar(value as string | number),
					description: firstString(row, [
						"description",
						"summary",
						"subtitle",
						"provider",
						"source",
					]),
					tone: inferStatTone(label),
				},
			];
		})
		.sort((a, b) => Number(b.value) - Number(a.value));
}
