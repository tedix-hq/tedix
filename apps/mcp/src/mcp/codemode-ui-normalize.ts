import { trimmedString } from "@tedix/worker-kit/text";
import { asRecord } from "@tedix/api-contract/utils/is-record";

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
	const record = asRecord(input);
	if (!record) throw new Error("ui.create_view expects an object input.");
	return {
		appId: trimmedString(record.appId),
		appName: trimmedString(record.appName),
		appSlug: trimmedString(record.appSlug),
		data: record.data,
		layoutId: trimmedString(record.layoutId),
		layoutSpec: record.layoutSpec,
		logoUrl: trimmedString(record.logoUrl),
		summary: trimmedString(record.summary),
		title: trimmedString(record.title),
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
