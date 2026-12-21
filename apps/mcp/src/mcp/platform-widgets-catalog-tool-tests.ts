export const CATALOG_TOOL_TESTS_LAYOUT = {
	root: "shell",
	elements: {
		shell: {
			type: "Stack",
			props: { gap: 4 },
			children: ["summary", "table"],
		},
		summary: {
			type: "KeyValuePanel",
			props: {
				variant: "plain",
				columns: 3,
				items: [
					{ label: "Total", value: { $state: "/total" } },
					{ label: "Limit", value: { $state: "/pagination/limit" } },
					{
						label: "Has more",
						value: { $state: "/pagination/hasMore" },
					},
				],
			},
			children: [],
		},
		table: {
			type: "DataTable",
			props: {
				data: { $state: "/tests" },
				columns: [
					{
						field: "toolName",
						header: "Tool",
						format: "text",
						sortable: true,
					},
					{
						field: "testType",
						header: "Type",
						format: "badge",
						sortable: true,
					},
					{
						field: "success",
						header: "Passed",
						format: "badge",
						sortable: true,
					},
					{
						field: "latencyMs",
						header: "Latency",
						format: "number",
						sortable: true,
					},
					{
						field: "errorClass",
						header: "Error",
						format: "badge",
						sortable: true,
					},
					{
						field: "outputValid",
						header: "Output",
						format: "badge",
						sortable: true,
					},
					{
						field: "testedAt",
						header: "Tested",
						format: "date",
						sortable: true,
					},
				],
				pageSize: 10,
				compact: true,
				striped: true,
			},
			children: [],
		},
	},
} as const;

export const CATALOG_TOOL_TEST_STATS_LAYOUT = {
	root: "stats",
	elements: {
		stats: {
			type: "StatGrid",
			props: {
				columns: { mobile: 1, tablet: 2, desktop: 4 },
				density: "compact",
				stats: [
					{
						label: "Total tools",
						value: { $state: "/totalTools" },
						tone: "info",
					},
					{
						label: "Tested",
						value: { $state: "/testedTools" },
						tone: "success",
					},
					{
						label: "Untested",
						value: { $state: "/untestedTools" },
						tone: "warning",
					},
					{
						label: "Total tests",
						value: { $state: "/totalTests" },
						tone: "default",
					},
					{
						label: "Passed",
						value: { $state: "/successfulTests" },
						tone: "success",
					},
					{
						label: "Failed",
						value: { $state: "/failedTests" },
						tone: "danger",
					},
					{
						label: "Success rate",
						value: { $state: "/overallSuccessRate" },
						tone: "success",
					},
					{
						label: "Avg latency",
						value: { $state: "/avgLatencyMs" },
						tone: "info",
					},
				],
			},
			children: [],
		},
	},
} as const;

export const CATALOG_DRIFT_REPORTS_LAYOUT = {
	root: "table",
	elements: {
		table: {
			type: "DataTable",
			props: {
				data: { $state: "/reports" },
				columns: [
					{
						field: "catalogAppName",
						header: "App",
						format: "text",
						sortable: true,
					},
					{
						field: "addedTools",
						header: "Added",
						format: "number",
						sortable: true,
					},
					{
						field: "removedTools",
						header: "Removed",
						format: "number",
						sortable: true,
					},
					{
						field: "changedTools",
						header: "Changed",
						format: "number",
						sortable: true,
					},
					{
						field: "checkedAt",
						header: "Checked",
						format: "date",
						sortable: true,
					},
					{
						field: "resolvedAt",
						header: "Resolved",
						format: "date",
						sortable: true,
					},
					{
						field: "summary",
						header: "Summary",
						format: "text",
						sortable: false,
					},
				],
				pageSize: 10,
				compact: true,
				striped: true,
			},
			children: [],
		},
	},
} as const;
