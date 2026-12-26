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
