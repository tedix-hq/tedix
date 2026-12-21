export const CATALOG_STATS_LAYOUT = {
	root: "shell",
	elements: {
		shell: {
			type: "Stack",
			props: { gap: 4 },
			children: ["stats", "sources"],
		},
		stats: {
			type: "StatGrid",
			props: {
				columns: { mobile: 1, tablet: 2, desktop: 4 },
				density: "compact",
				stats: [
					{
						label: "Catalog apps",
						value: { $state: "/total" },
						tone: "info",
					},
					{
						label: "MCP apps",
						value: { $state: "/mcp" },
						tone: "success",
					},
					{
						label: "Interactive",
						value: { $state: "/withInteractive" },
						tone: "default",
					},
					{
						label: "Write tools",
						value: { $state: "/withWrites" },
						tone: "warning",
					},
				],
			},
			children: [],
		},
		sources: {
			type: "DataTable",
			props: {
				data: { $state: "/sourceBreakdown" },
				columns: [
					{
						field: "source",
						header: "Source",
						format: "badge",
						sortable: true,
					},
					{
						field: "count",
						header: "Apps",
						format: "number",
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

export const CATALOG_HEALTH_SUMMARY_LAYOUT = {
	root: "stats",
	elements: {
		stats: {
			type: "StatGrid",
			props: {
				columns: { mobile: 1, tablet: 2, desktop: 4 },
				density: "compact",
				stats: [
					{ label: "Total", value: { $state: "/total" }, tone: "info" },
					{
						label: "Healthy",
						value: { $state: "/healthy" },
						tone: "success",
					},
					{
						label: "Degraded",
						value: { $state: "/degraded" },
						tone: "warning",
					},
					{
						label: "Unhealthy",
						value: { $state: "/unhealthy" },
						tone: "danger",
					},
					{
						label: "Requires auth",
						value: { $state: "/requiresAuth" },
						tone: "default",
					},
					{
						label: "Blocked",
						value: { $state: "/blocked" },
						tone: "danger",
					},
					{
						label: "Unsupported",
						value: { $state: "/unsupported" },
						tone: "warning",
					},
					{
						label: "Unknown",
						value: { $state: "/unknown" },
						tone: "default",
					},
				],
			},
			children: [],
		},
	},
} as const;

export const CATALOG_SYNC_LOGS_LAYOUT = {
	root: "table",
	elements: {
		table: {
			type: "DataTable",
			props: {
				data: { $state: "/logs" },
				columns: [
					{
						field: "syncType",
						header: "Type",
						format: "badge",
						sortable: true,
					},
					{
						field: "source",
						header: "Source",
						format: "text",
						sortable: true,
					},
					{
						field: "status",
						header: "Status",
						format: "badge",
						sortable: true,
					},
					{
						field: "appsDiscovered",
						header: "Discovered",
						format: "number",
						sortable: true,
					},
					{
						field: "appsUpdated",
						header: "Updated",
						format: "number",
						sortable: true,
					},
					{
						field: "appsFailed",
						header: "Failed",
						format: "number",
						sortable: true,
					},
					{
						field: "startedAt",
						header: "Started",
						format: "date",
						sortable: true,
					},
					{
						field: "completedAt",
						header: "Completed",
						format: "date",
						sortable: true,
					},
					{
						field: "error",
						header: "Error",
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

export {
	CATALOG_TOOL_TESTS_LAYOUT,
	CATALOG_TOOL_TEST_STATS_LAYOUT,
	CATALOG_DRIFT_REPORTS_LAYOUT,
} from "./platform-widgets-catalog-tool-tests";
