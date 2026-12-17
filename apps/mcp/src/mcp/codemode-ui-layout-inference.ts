import { autoFixSpec, isNonEmptySpec, validateSpec } from "@json-render/core";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { buildChartLayout, findChartCandidate } from "./codemode-ui-charts";
import {
	humanizeSlug,
	type InferredLayout,
	recordFrom,
	type UiViewInput,
	type UiVisualKind,
} from "./codemode-ui-normalize";
import {
	buildComparisonLayout,
	buildDashboardLayout,
	buildRankingLayout,
	buildStatsLayout,
	buildSummaryLayoutSpec,
	buildTableLayout,
	buildTimelineLayout,
} from "./layout-builders";
import {
	findPrimaryTableCandidate,
	findTimelineCandidate,
	isComparisonCandidate,
	isTimelineCandidate,
} from "./layout-candidates";
import {
	buildBarListItems,
	extractDashboardStats,
	extractStatItems,
	shouldUseDashboardLayout,
} from "./layout-normalizers";
import type { ServerContext } from "./server-context";
import { isWidgetAppSlug } from "./utils/widget-app";

interface UiViewApp {
	id: string;
	slug: string;
	name: string;
	logoUrl?: string;
}

export function createCodeModeUiView(
	serverCtx: ServerContext,
	input: UiViewInput,
): Record<string, unknown> {
	// Bare record arrays are part of the public contract and normalize under
	// `rows`, one of the keys layout inference recognizes. Any other scalar or
	// non-object data still throws because it cannot provide stable bindings.
	const recordArray =
		Array.isArray(input.data) && input.data.every(isRecord) ? input.data : null;
	const data = recordArray ? { rows: recordArray } : recordFrom(input.data);
	if (!data) {
		throw new Error(
			"ui.create_view requires data to be a JSON object or an array of records",
		);
	}

	const inferFallback = () =>
		inferJsonRenderLayout(data, {
			summary: input.summary,
			title: input.title,
			visualKind: input.visualKind ?? "auto",
		});
	const explicitLayoutSpec =
		input.layoutSpec === undefined ? null : recordFrom(input.layoutSpec);
	const explicitValidation = explicitLayoutSpec
		? normalizeJsonRenderLayoutSpec(explicitLayoutSpec)
		: null;
	const inferred: InferredLayout =
		explicitValidation?.valid && explicitValidation.layoutSpec
			? { layoutSpec: explicitValidation.layoutSpec }
			: inferFallback();
	let validation = normalizeJsonRenderLayoutSpec(inferred.layoutSpec);
	let layoutSpec = validation.layoutSpec;
	if (!validation.valid || !layoutSpec) {
		const summaryValidation = normalizeJsonRenderLayoutSpec(
			buildSummaryLayoutSpec(
				input.title ?? "Generated view",
				input.summary,
				data,
			),
		);
		validation = summaryValidation;
		layoutSpec = summaryValidation.layoutSpec;
	}
	if (!validation.valid || !layoutSpec) {
		throw new Error(
			`Invalid json-render layoutSpec: ${validation.issues.join("; ")}`,
		);
	}

	const outputData: Record<string, unknown> = inferred.viewData
		? {
				...data,
				_view: {
					...recordFrom(data._view),
					...inferred.viewData,
				},
			}
		: data;
	const app = normalizeUiViewApp(serverCtx, input);
	const layoutId = normalizeUiLayoutId(
		input.layoutId ?? input.title ?? "generated view",
	);
	const resourceUri = `ui://widgets/mcp-app/${app.slug}/r/${layoutId}.html`;
	const title = input.title ?? input.summary ?? `${app.name} view`;

	return {
		...outputData,
		title,
		...(input.summary ? { summary: input.summary } : {}),
		layoutSpec,
		app,
		_meta: codeModeViewResultMeta(app, resourceUri, outputData._meta),
	};
}

function inferJsonRenderLayout(
	data: Record<string, unknown>,
	options: {
		summary?: string;
		title?: string;
		visualKind: UiVisualKind;
	},
): InferredLayout {
	const title = options.title ?? "Generated view";
	const table = findPrimaryTableCandidate(data);
	const timeline = findTimelineCandidate(data, table);
	const chart = findChartCandidate(table, options.visualKind);

	if (options.visualKind === "comparison") {
		return table
			? buildComparisonLayout(title, options.summary, table)
			: { layoutSpec: buildSummaryLayoutSpec(title, options.summary, data) };
	}
	if (options.visualKind === "timeline") {
		return timeline
			? buildTimelineLayout(title, options.summary, timeline)
			: { layoutSpec: buildSummaryLayoutSpec(title, options.summary, data) };
	}
	if (options.visualKind === "stats") {
		return buildStatsLayout(title, options.summary, data);
	}
	if (
		options.visualKind === "chart" ||
		options.visualKind === "timeSeries" ||
		options.visualKind === "categoricalCounts" ||
		options.visualKind === "rankedMetrics"
	) {
		return chart
			? buildChartLayout(title, options.summary, chart)
			: table
				? buildTableLayout(title, options.summary, table, data)
				: { layoutSpec: buildSummaryLayoutSpec(title, options.summary, data) };
	}
	if (options.visualKind === "details" || options.visualKind === "summary") {
		return { layoutSpec: buildSummaryLayoutSpec(title, options.summary, data) };
	}
	if (options.visualKind === "table") {
		return table
			? buildTableLayout(title, options.summary, table, data)
			: { layoutSpec: buildSummaryLayoutSpec(title, options.summary, data) };
	}

	if (table) {
		if (isComparisonCandidate(table.rows)) {
			return buildComparisonLayout(title, options.summary, table);
		}
		if (chart?.variant === "line" || chart?.variant === "area") {
			return buildChartLayout(title, options.summary, chart);
		}
		const stats = extractDashboardStats(data, table);
		if (shouldUseDashboardLayout(data, table, stats, timeline)) {
			return buildDashboardLayout(
				title,
				options.summary,
				table,
				stats,
				timeline,
			);
		}
		const bars = buildBarListItems(table.rows);
		if (bars.length >= 3) {
			return buildRankingLayout(title, options.summary, table, bars);
		}
		if (isTimelineCandidate(table.rows)) {
			return buildTimelineLayout(title, options.summary, table);
		}
		return buildTableLayout(title, options.summary, table, data);
	}

	const stats = extractStatItems(data);
	if (stats.length >= 2) {
		return buildStatsLayout(title, options.summary, data);
	}

	return { layoutSpec: buildSummaryLayoutSpec(title, options.summary, data) };
}

export function normalizeJsonRenderLayoutSpec(input: unknown): {
	valid: boolean;
	issues: string[];
	layoutSpec?: Record<string, unknown>;
} {
	const spec = recordFrom(input);
	if (!spec || !isNonEmptySpec(spec as never)) {
		return {
			valid: false,
			issues: ["layoutSpec must be a non-empty json-render object."],
		};
	}

	const initial = validateSpec(spec as never);
	if (initial.valid) {
		return { valid: true, issues: [], layoutSpec: spec };
	}

	const { spec: fixed } = autoFixSpec(spec as never);
	const fixedRecord = recordFrom(fixed);
	const recheck = validateSpec(fixed as never);
	if (fixedRecord && recheck.valid) {
		return { valid: true, issues: [], layoutSpec: fixedRecord };
	}

	return {
		valid: false,
		issues: readJsonRenderIssues(recheck.issues ?? initial.issues),
	};
}

function readJsonRenderIssues(issues: unknown): string[] {
	if (!Array.isArray(issues)) return ["Unknown json-render validation error."];
	const messages = issues
		.map((issue) => {
			const record = recordFrom(issue);
			return typeof record?.message === "string" ? record.message : null;
		})
		.filter((message): message is string => Boolean(message));
	return messages.length > 0
		? messages.slice(0, 8)
		: ["Unknown json-render validation error."];
}

export function codeModeViewResultMeta(
	app: UiViewApp,
	resourceUri: string,
	existingMeta?: unknown,
): Record<string, unknown> {
	const existing = recordFrom(existingMeta) ?? {};
	return {
		...existing,
		"openai/outputTemplate": resourceUri,
		ui: {
			...recordFrom(existing.ui),
			app,
			resourceUri,
		},
	};
}

export function normalizeUiViewApp(
	serverCtx: ServerContext,
	input: UiViewInput,
): UiViewApp {
	const slug = isWidgetAppSlug(input.appSlug)
		? input.appSlug
		: serverCtx.appSlug;
	const name =
		input.appName ??
		(slug === serverCtx.appSlug
			? (serverCtx.app?.name ?? humanizeSlug(slug))
			: humanizeSlug(slug));
	const logoUrl =
		input.logoUrl ??
		(slug === serverCtx.appSlug ? serverCtx.app?.logoUrl : undefined);
	return {
		id: input.appId ?? (slug === serverCtx.appSlug ? serverCtx.appId : slug),
		slug,
		name,
		...(logoUrl ? { logoUrl } : {}),
	};
}

function normalizeUiLayoutId(value: string): string {
	const normalized = value
		.trim()
		.toLowerCase()
		.replace(/^\/?r\//, "")
		.replace(/\.html$/, "")
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+/, "")
		.slice(0, 72)
		.replace(/-+$/, "");
	return normalized || "generated-view";
}
