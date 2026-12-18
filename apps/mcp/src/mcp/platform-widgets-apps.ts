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
