import { optionalString, recordFrom } from "./codemode-ui-fields";

export {
	firstString,
	humanizeSlug,
	inferCurrency,
	inferStatFormat,
	inferStatTone,
	isNumericString,
	isUiScalar,
	normalizeOffers,
	normalizePrice,
	normalizeRating,
	normalizeSeller,
	normalizeStatItem,
	normalizeTimelineStatus,
	optionalString,
	parseNumericString,
	recordArrayFrom,
	recordFrom,
	selectTableColumns,
	statusBadgeVariant,
	statusTone,
	stringifyUiScalar,
} from "./codemode-ui-fields";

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
