import { isRecord } from "@tedix/api-contract/utils/is-record";

export interface UiViewInput {
	appId?: string;
	appName?: string;
	appSlug?: string;
	data?: unknown;
	layoutId?: string;
	layoutSpec?: unknown;
	logoUrl?: string;
	summary?: string;
	title?: string;
	visualKind?: UiVisualKind;
}

export interface TableCandidate {
	path: string;
	rows: Record<string, unknown>[];
}

export type UiVisualKind =
	| "auto"
	| "categoricalCounts"
	| "chart"
	| "comparison"
	| "details"
	| "rankedMetrics"
	| "stats"
	| "summary"
	| "table"
	| "timeSeries"
	| "timeline";

export interface InferredLayout {
	layoutSpec: Record<string, unknown>;
	viewData?: Record<string, unknown>;
}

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

export function normalizeUiViewInput(input: unknown): UiViewInput {
	const record = recordFrom(input);
	if (!record) throw new Error("ui.create_view expects an object input.");
	return {
		appId: optionalString(record.appId),
		appName: optionalString(record.appName),
		appSlug: optionalString(record.appSlug),
		data: record.data,
		layoutId: optionalString(record.layoutId),
		layoutSpec: record.layoutSpec,
		logoUrl: optionalString(record.logoUrl),
		summary: optionalString(record.summary),
		title: optionalString(record.title),
		visualKind: normalizeUiVisualKind(record.visualKind),
	};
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

export function normalizePrice(
	row: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const value =
		row.price ??
		row.priceEUR ??
		row.priceUsd ??
		row.priceUSD ??
		row.priceText ??
		row.priceDisplay ??
		row.amount ??
		row.cost ??
		row.total ??
		row.lowestPrice;
	const explicitCurrency = firstString(row, ["currency", "priceCurrency"]);
	const currency =
		explicitCurrency ??
		(row.priceEUR !== undefined
			? "EUR"
			: row.priceUsd !== undefined || row.priceUSD !== undefined
				? "USD"
				: undefined) ??
		(typeof value === "string" ? inferCurrencyFromText(value) : undefined) ??
		"USD";
	if (isRecord(value) && typeof value.amount === "number") {
		return {
			amount: value.amount,
			currency: firstString(value, ["currency"]) ?? currency,
			...(typeof value.original === "number"
				? { original: value.original }
				: {}),
			...(firstString(value, ["formatted"])
				? {
						formatted: firstString(value, ["formatted"]),
					}
				: {}),
		};
	}
	if (typeof value === "number") {
		return {
			amount: value,
			currency,
			...(firstString(row, ["priceDisplay", "priceText", "formattedPrice"])
				? {
						formatted: firstString(row, [
							"priceDisplay",
							"priceText",
							"formattedPrice",
						]),
					}
				: {}),
		};
	}
	if (typeof value === "string") {
		const amount = parseNumericString(value);
		if (typeof amount === "number") {
			return {
				amount,
				currency: inferCurrencyFromText(value) ?? currency,
				formatted: value,
			};
		}
	}
	return undefined;
}

export function normalizeRating(
	row: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const value = row.rating ?? row.score;
	if (isRecord(value) && typeof value.value === "number") {
		return {
			value: value.value,
			...(typeof value.count === "number" ? { count: value.count } : {}),
			...(typeof value.max === "number" ? { max: value.max } : {}),
		};
	}
	if (typeof value === "number") return { value, max: value > 5 ? 100 : 5 };
	return undefined;
}

export function normalizeOffers(
	row: Record<string, unknown>,
): Record<string, unknown>[] {
	const offers = Array.isArray(row.offers) ? row.offers.filter(recordFrom) : [];
	return offers.flatMap((offer, index) => {
		const price = offer.price;
		const amount =
			typeof price === "number"
				? price
				: typeof price === "string"
					? parseNumericString(price)
					: null;
		if (typeof amount !== "number") return [];
		const merchantName =
			firstString(offer, ["merchantName", "merchant", "seller", "store"]) ??
			`Offer ${index + 1}`;
		return {
			merchantName,
			price: amount,
			currency:
				firstString(offer, ["currency"]) ??
				inferCurrencyFromText(typeof price === "string" ? price : "") ??
				firstString(row, ["currency"]) ??
				"USD",
			...(firstString(offer, ["merchantId"])
				? {
						merchantId: firstString(offer, ["merchantId"]),
					}
				: {}),
			...(firstString(offer, ["url", "link", "href"])
				? {
						url: firstString(offer, ["url", "link", "href"]),
					}
				: {}),
		};
	});
}

export function normalizeSeller(
	row: Record<string, unknown>,
): Record<string, unknown> | undefined {
	const name = firstString(row, [
		"sellerName",
		"seller",
		"merchant",
		"merchantName",
	]);
	if (!name) return undefined;
	return {
		name,
		...(firstString(row, ["sellerId", "merchantId"])
			? {
					id: firstString(row, ["sellerId", "merchantId"]),
				}
			: {}),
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

export function inferCurrency(
	rows: Record<string, unknown>[],
): string | undefined {
	for (const row of rows) {
		const explicit = firstString(row, ["currency", "priceCurrency"]);
		if (explicit) return explicit;
		if (row.priceEUR !== undefined) return "EUR";
		if (row.priceUsd !== undefined || row.priceUSD !== undefined) return "USD";
		const price = row.price;
		if (isRecord(price)) {
			const currency = firstString(price, ["currency"]);
			if (currency) return currency;
		}
		if (typeof price === "string") {
			const currency = inferCurrencyFromText(price);
			if (currency) return currency;
		}
		for (const key of ["priceText", "priceDisplay", "formattedPrice"]) {
			const currency = inferCurrencyFromText(firstString(row, [key]) ?? "");
			if (currency) return currency;
		}
	}
	return undefined;
}

function inferCurrencyFromText(value: string): string | undefined {
	if (value.includes("€")) return "EUR";
	if (value.includes("£")) return "GBP";
	if (value.includes("$")) return "USD";
	return undefined;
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

function normalizeUiVisualKind(value: unknown): UiVisualKind | undefined {
	return value === "auto" ||
		value === "categoricalCounts" ||
		value === "chart" ||
		value === "comparison" ||
		value === "details" ||
		value === "rankedMetrics" ||
		value === "stats" ||
		value === "summary" ||
		value === "table" ||
		value === "timeSeries" ||
		value === "timeline"
		? value
		: undefined;
}
