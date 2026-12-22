import type { InferredLayout, TableCandidate } from "./codemode-ui-normalize";
import { inferCurrency } from "./codemode-ui-offers";
import {
	humanizeSlug,
	isUiScalar,
	selectTableColumns,
	stringifyUiScalar,
} from "./codemode-ui-records";
import {
	normalizeComparisonItem,
	normalizeTimelineItem,
} from "./layout-normalizers";

export function buildTableLayoutSpec(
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

export function buildSummaryLayoutSpec(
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

export function buildComparisonLayout(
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

export function buildTimelineLayout(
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
