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

export const OPENAPI_IMPORT_PREVIEW_LAYOUT = {
	root: "shell",
	elements: {
		shell: {
			type: "Stack",
			props: { gap: 4 },
			children: ["stats", "items"],
		},
		stats: {
			type: "StatGrid",
			props: {
				columns: { mobile: 1, tablet: 2, desktop: 4 },
				density: "compact",
				stats: [
					{
						label: "Operations",
						value: { $state: "/totalOperations" },
						tone: "info",
					},
					{
						label: "Planned",
						value: { $state: "/planned" },
						tone: "default",
					},
					{
						label: "Created",
						value: { $state: "/created" },
						tone: "success",
					},
					{
						label: "Updated",
						value: { $state: "/updated" },
						tone: "warning",
					},
					{
						label: "In sync",
						value: { $state: "/inSync" },
						tone: "success",
					},
					{
						label: "Deleted",
						value: { $state: "/deleted" },
						tone: "danger",
					},
					{
						label: "Skipped",
						value: { $state: "/skipped" },
						tone: "default",
					},
					{
						label: "Failed",
						value: { $state: "/failed" },
						tone: "danger",
					},
				],
			},
			children: [],
		},
		items: {
			type: "DataTable",
			props: {
				data: { $state: "/items" },
				columns: [
					{
						field: "toolId",
						header: "Tool",
						format: "text",
						sortable: true,
					},
					{
						field: "method",
						header: "Method",
						format: "badge",
						sortable: true,
					},
					{
						field: "path",
						header: "Path",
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
						field: "message",
						header: "Message",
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

export const APPS_LIST_LAYOUT = {
	root: "table",
	elements: {
		table: {
			type: "DataTable",
			props: {
				data: { $state: "/data" },
				columns: [
					{
						field: "name",
						header: "Name",
						format: "text",
						sortable: true,
					},
					{
						field: "slug",
						header: "Slug",
						format: "text",
						sortable: true,
					},
					{
						field: "visibility",
						header: "Visibility",
						format: "badge",
						sortable: true,
					},
					{
						field: "discoveryStatus",
						header: "Discovery",
						format: "badge",
						sortable: true,
					},
					{
						field: "appStoreStatus",
						header: "Store",
						format: "badge",
						sortable: true,
					},
					{
						field: "updatedAt",
						header: "Updated",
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

export const MCP_PROTOCOL_PROBE_LAYOUT = {
	root: "shell",
	elements: {
		shell: {
			type: "Stack",
			props: { gap: 4 },
			children: ["summary", "checks"],
		},
		summary: {
			type: "StatGrid",
			props: {
				columns: { mobile: 1, tablet: 2, desktop: 4 },
				density: "compact",
				stats: [
					{
						label: "Passed",
						value: { $state: "/passCount" },
						tone: "success",
					},
					{
						label: "Failed",
						value: { $state: "/failCount" },
						tone: "danger",
					},
					{
						label: "Duration",
						value: { $state: "/totalDurationMs" },
						tone: "info",
					},
					{
						label: "All passed",
						value: { $state: "/allPassed" },
						tone: "default",
					},
				],
			},
			children: [],
		},
		checks: {
			type: "DataTable",
			props: {
				data: { $state: "/checks" },
				columns: [
					{
						field: "name",
						header: "Check",
						format: "text",
						sortable: true,
					},
					{
						field: "passed",
						header: "Passed",
						format: "badge",
						sortable: true,
					},
					{
						field: "detail",
						header: "Detail",
						format: "text",
						sortable: false,
					},
					{
						field: "durationMs",
						header: "ms",
						format: "number",
						sortable: true,
					},
				],
				pageSize: 12,
				compact: true,
				striped: true,
			},
			children: [],
		},
	},
} as const;

export const TEDI_EMAIL_ADDRESS_REQUESTS_LAYOUT = {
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
					{ label: "Addresses", value: { $state: "/total" } },
					{ label: "Default status", value: "reserved" },
					{ label: "Provider", value: "Cloudflare Email" },
				],
			},
			children: [],
		},
		table: {
			type: "DataTable",
			props: {
				data: { $state: "/addresses" },
				columns: [
					{
						field: "address",
						header: "Address",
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
						field: "kind",
						header: "Kind",
						format: "badge",
						sortable: true,
					},
					{
						field: "domain",
						header: "Domain",
						format: "text",
						sortable: true,
					},
					{
						field: "tediId",
						header: "Tedi",
						format: "text",
						sortable: true,
					},
					{
						field: "organizationId",
						header: "Org",
						format: "text",
						sortable: true,
					},
					{
						field: "updatedAt",
						header: "Updated",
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

export const WORKFLOW_STATUS_LAYOUT = {
	root: "shell",
	elements: {
		shell: {
			type: "Stack",
			props: { gap: 4 },
			children: ["summary", "timeline"],
		},
		summary: {
			type: "KeyValuePanel",
			props: {
				variant: "plain",
				columns: 2,
				items: [
					{ label: "Workflow", value: { $state: "/data/id" } },
					{
						label: "Status",
						value: { $state: "/data/status" },
						tone: "info",
						badge: { $state: "/data/status" },
					},
					{ label: "Type", value: { $state: "/data/workflowType" } },
					{ label: "App", value: { $state: "/data/appId" } },
				],
			},
			children: [],
		},
		timeline: {
			type: "StatusTimeline",
			props: {
				variant: "plain",
				items: [
					{
						title: "Queued",
						status: "completed",
						description: "Execution was accepted by the platform.",
					},
					{
						title: "Current state",
						status: "current",
						statusLabel: { $state: "/data/status" },
						description: { $state: "/data.message" },
					},
				],
			},
			children: [],
		},
	},
} as const;

export const WORKFLOW_RUNS_LAYOUT = {
	root: "shell",
	elements: {
		shell: {
			type: "Stack",
			props: { gap: 4 },
			children: ["runs"],
		},
		runs: {
			type: "DataTable",
			props: {
				data: { $state: "/runs" },
				columns: [
					{
						field: "workflowType",
						header: "Workflow",
						format: "badge",
						sortable: true,
					},
					{
						field: "status",
						header: "Status",
						format: "badge",
						sortable: true,
					},
					{
						field: "trigger",
						header: "Trigger",
						format: "badge",
						sortable: true,
					},
					{
						field: "target",
						header: "Target",
						format: "text",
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
						field: "errorCount",
						header: "Errors",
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
