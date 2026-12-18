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
