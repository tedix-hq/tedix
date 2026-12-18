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
