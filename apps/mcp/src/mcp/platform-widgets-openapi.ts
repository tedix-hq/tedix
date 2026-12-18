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
