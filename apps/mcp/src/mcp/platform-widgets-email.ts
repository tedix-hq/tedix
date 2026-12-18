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
