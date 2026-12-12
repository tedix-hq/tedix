import { autoFixSpec, isNonEmptySpec, validateSpec } from "@json-render/core";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	buildChartLayout,
	findChartCandidate,
	findLabelKey,
	findRankingMetricKey,
	findStatusKey,
} from "./codemode-ui-charts";
import {
	firstString,
	humanizeSlug,
	inferCurrency,
	type InferredLayout,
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
	parseNumericString,
	recordArrayFrom,
	recordFrom,
	selectTableColumns,
	statusBadgeVariant,
	statusTone,
	stringifyUiScalar,
	type TableCandidate,
	type UiViewInput,
	type UiVisualKind,
} from "./codemode-ui-normalize";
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

function findPrimaryTableCandidate(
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

function findRecordArray(
	value: unknown,
	path: string[] = [],
	depth = 0,
): TableCandidate | null {
	if (depth > 3) return null;
	const rows = recordArrayFrom(value);
	if (rows) return { path: `/${path.join("/")}`, rows };
	const record = recordFrom(value);
	if (!record) return null;
	for (const [key, nested] of Object.entries(record)) {
		if (isNonTableArrayKey(key)) continue;
		const candidate = findRecordArray(nested, [...path, key], depth + 1);
		if (candidate) return candidate;
	}
	return null;
}

function findTimelineCandidate(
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

function isNonTableArrayKey(key: string): boolean {
	return /^(stats|metrics|kpis|summaryStats|tableStats|comparisonItems|timelineItems|barItems|chartData)$/i.test(
		key,
	);
}

function buildTableLayout(
	title: string,
	summary: string | undefined,
	table: TableCandidate,
	data: Record<string, unknown>,
): InferredLayout {
	const stats = extractDashboardStats(data, table).slice(0, 8);
	if (stats.length < 2) {
		return { layoutSpec: buildTableLayoutSpec(title, summary, table, false) };
	}
	return {
		viewData: { tableStats: stats },
		layoutSpec: buildTableLayoutSpec(title, summary, table, true),
	};
}

function buildDashboardLayout(
	title: string,
	summary: string | undefined,
	table: TableCandidate,
	stats: Array<Record<string, unknown>>,
	timeline: TableCandidate | null,
): InferredLayout {
	const viewData: Record<string, unknown> = {
		dashboardStats: stats.slice(0, 8),
	};
	const children = [
		"title",
		...(summary ? ["summary"] : []),
		...(stats.length >= 2 ? ["stats"] : []),
		"table",
		...(timeline ? ["timeline"] : []),
	];
	if (timeline) {
		viewData.timelineItems = timeline.rows
			.slice(0, 12)
			.map((row, index) => normalizeTimelineItem(row, index));
	}
	return {
		viewData,
		layoutSpec: {
			root: "shell",
			elements: {
				shell: {
					type: "Stack",
					props: { gap: 3 },
					children,
				},
				title: {
					type: "Text",
					props: { text: title, variant: "default" },
					children: [],
				},
				...(summary
					? {
							summary: {
								type: "Text",
								props: { text: summary, variant: "muted" },
								children: [],
							},
						}
					: {}),
				...(stats.length >= 2
					? {
							stats: {
								type: "StatGrid",
								props: {
									stats: { $state: "/_view/dashboardStats" },
									columns: { mobile: 2, tablet: 4, desktop: 4 },
									variant: "minimal",
									density: "compact",
								},
								children: [],
							},
						}
					: {}),
				table: {
					type: "DataTable",
					props: {
						columns: selectTableColumns(table.rows),
						data: { $state: table.path },
						pageSize: 10,
						striped: true,
						compact: true,
					},
					children: [],
				},
				...(timeline
					? {
							timeline: {
								type: "StatusTimeline",
								props: {
									items: { $state: "/_view/timelineItems" },
									title: "Activity",
									density: "compact",
									showConnectors: true,
									variant: "plain",
								},
								children: [],
							},
						}
					: {}),
			},
		},
	};
}

function buildRankingLayout(
	title: string,
	summary: string | undefined,
	table: TableCandidate,
	bars: Array<Record<string, unknown>>,
): InferredLayout {
	return {
		viewData: { barItems: bars.slice(0, 12) },
		layoutSpec: {
			root: "shell",
			elements: {
				shell: {
					type: "Stack",
					props: { gap: 3 },
					children: ["title", ...(summary ? ["summary"] : []), "bars", "table"],
				},
				title: {
					type: "Text",
					props: { text: title, variant: "default" },
					children: [],
				},
				...(summary
					? {
							summary: {
								type: "Text",
								props: { text: summary, variant: "muted" },
								children: [],
							},
						}
					: {}),
				bars: {
					type: "BarList",
					props: {
						items: { $state: "/_view/barItems" },
						showValues: true,
						sort: "desc",
						limit: 12,
						variant: "plain",
					},
					children: [],
				},
				table: {
					type: "DataTable",
					props: {
						columns: selectTableColumns(table.rows),
						data: { $state: table.path },
						pageSize: 10,
						striped: true,
						compact: true,
					},
					children: [],
				},
			},
		},
	};
}

function buildTableLayoutSpec(
	title: string,
	summary: string | undefined,
	table: TableCandidate,
	includeStats = false,
): Record<string, unknown> {
	const columns = selectTableColumns(table.rows);
	const children = [
		"title",
		...(summary ? ["summary"] : []),
		...(includeStats ? ["stats"] : []),
		"table",
	];
	return {
		root: "shell",
		elements: {
			shell: {
				type: "Stack",
				props: { gap: 3 },
				children,
			},
			title: {
				type: "Text",
				props: { text: title, variant: "default" },
				children: [],
			},
			...(summary
				? {
						summary: {
							type: "Text",
							props: { text: summary, variant: "muted" },
							children: [],
						},
					}
				: {}),
			...(includeStats
				? {
						stats: {
							type: "StatGrid",
							props: {
								stats: { $state: "/_view/tableStats" },
								columns: { mobile: 2, tablet: 4, desktop: 4 },
								variant: "minimal",
								density: "compact",
							},
							children: [],
						},
					}
				: {}),
			table: {
				type: "DataTable",
				props: {
					columns,
					data: { $state: table.path },
					pageSize: 10,
					striped: true,
					compact: true,
				},
				children: [],
			},
		},
	};
}

function buildSummaryLayoutSpec(
	title: string,
	summary: string | undefined,
	data: Record<string, unknown>,
): Record<string, unknown> {
	const summaryItems = Object.entries(data)
		.filter((entry): entry is [string, string | number | boolean | null] =>
			isUiScalar(entry[1]),
		)
		.slice(0, 12)
		.map(([key, value]) => ({
			label: humanizeSlug(key),
			value: stringifyUiScalar(value),
		}));
	const description = summary ?? "Structured response summary";
	return {
		root: "shell",
		elements: {
			shell: {
				type: "Stack",
				props: { gap: 3 },
				children:
					summaryItems.length > 0
						? ["title", "summary", "facts"]
						: ["title", "summary"],
			},
			title: {
				type: "Text",
				props: { text: title, variant: "default" },
				children: [],
			},
			summary: {
				type: "Text",
				props: { text: description, variant: "muted" },
				children: [],
			},
			...(summaryItems.length > 0
				? {
						facts: {
							type: "KeyValuePanel",
							props: {
								items: summaryItems,
								columns: 2,
								density: "compact",
								variant: "plain",
							},
							children: [],
						},
					}
				: {}),
		},
	};
}

function buildComparisonLayout(
	title: string,
	summary: string | undefined,
	table: TableCandidate,
): InferredLayout {
	const items = table.rows
		.slice(0, 24)
		.map((row, index) => normalizeComparisonItem(row, index));
	return {
		viewData: { comparisonItems: items },
		layoutSpec: {
			root: "shell",
			elements: {
				shell: {
					type: "Stack",
					props: { gap: 3 },
					children: summary
						? ["title", "summary", "comparison"]
						: ["title", "comparison"],
				},
				title: {
					type: "Text",
					props: { text: title, variant: "default" },
					children: [],
				},
				...(summary
					? {
							summary: {
								type: "Text",
								props: { text: summary, variant: "muted" },
								children: [],
							},
						}
					: {}),
				comparison: {
					type: "ComparisonLayout",
					props: {
						results: { $state: "/_view/comparisonItems" },
						query: title,
						currency: inferCurrency(table.rows) ?? "USD",
						vertical: "ecommerce",
						sortBy: "price",
						hideFilters: false,
						allowFullscreen: true,
					},
					children: [],
				},
			},
		},
	};
}

function buildTimelineLayout(
	title: string,
	summary: string | undefined,
	table: TableCandidate,
): InferredLayout {
	const items = table.rows
		.slice(0, 24)
		.map((row, index) => normalizeTimelineItem(row, index));
	return {
		viewData: { timelineItems: items },
		layoutSpec: {
			root: "shell",
			elements: {
				shell: {
					type: "Stack",
					props: { gap: 3 },
					children: ["timeline"],
				},
				timeline: {
					type: "StatusTimeline",
					props: {
						items: { $state: "/_view/timelineItems" },
						title,
						...(summary ? { description: summary } : {}),
						density: "compact",
						showConnectors: true,
						variant: "plain",
					},
					children: [],
				},
			},
		},
	};
}

function buildStatsLayout(
	title: string,
	summary: string | undefined,
	data: Record<string, unknown>,
): InferredLayout {
	const stats = extractStatItems(data).slice(0, 8);
	if (stats.length === 0) {
		return { layoutSpec: buildSummaryLayoutSpec(title, summary, data) };
	}
	return {
		viewData: { stats },
		layoutSpec: {
			root: "shell",
			elements: {
				shell: {
					type: "Stack",
					props: { gap: 3 },
					children: ["stats"],
				},
				stats: {
					type: "StatGrid",
					props: {
						stats: { $state: "/_view/stats" },
						title,
						...(summary ? { description: summary } : {}),
						columns: { mobile: 2, tablet: 4, desktop: 4 },
						variant: "minimal",
						density: "compact",
					},
					children: [],
				},
			},
		},
	};
}

function isComparisonCandidate(rows: Record<string, unknown>[]): boolean {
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

function isTimelineCandidate(rows: Record<string, unknown>[]): boolean {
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

function normalizeComparisonItem(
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

function comparisonSubtitleFromRow(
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

function normalizeTimelineItem(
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

function extractStatItems(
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

function extractDashboardStats(
	data: Record<string, unknown>,
	table: TableCandidate | null,
): Array<Record<string, unknown>> {
	const explicit = extractStatItems(data);
	if (explicit.length >= 2) return explicit;
	if (!table) return explicit;
	const derived = deriveTableStats(table.rows);
	return derived.length >= 2 ? derived : explicit;
}

function shouldUseDashboardLayout(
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

function deriveTableStats(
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

function buildBarListItems(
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
		issues: readJsonRenderIssues(initial.issues ?? recheck.issues),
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
		.replace(/^-+|-+$/g, "")
		.slice(0, 72);
	return normalized || "generated-view";
}
