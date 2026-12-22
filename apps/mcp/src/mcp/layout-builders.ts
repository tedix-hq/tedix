import type { InferredLayout, TableCandidate } from "./codemode-ui-normalize";
import { selectTableColumns } from "./codemode-ui-records";
import {
	buildSummaryLayoutSpec,
	buildTableLayoutSpec,
} from "./layout-spec-builders";
import {
	extractDashboardStats,
	extractStatItems,
	normalizeTimelineItem,
} from "./layout-normalizers";

export {
	buildComparisonLayout,
	buildSummaryLayoutSpec,
	buildTableLayoutSpec,
	buildTimelineLayout,
} from "./layout-spec-builders";

export function buildTableLayout(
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

export function buildDashboardLayout(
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

export function buildRankingLayout(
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

export function buildStatsLayout(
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
