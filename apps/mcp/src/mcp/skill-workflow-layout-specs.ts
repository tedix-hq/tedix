import type { JsonValue } from "@tedix/api-contract/schemas/common";

// Binds skills/runWorkflowHistory output: { runs: SkillRunSummary[] } with
// skillSlug/status/startedAt/completedAt per run. Status stays the raw enum
// (queued/running/paused/completed/failed/canceled); DataTable badge format
// humanizes and colors it.
export const SKILL_WORKFLOW_HISTORY_LAYOUT_SPEC: Record<string, JsonValue> = {
	root: "shell",
	elements: {
		shell: {
			type: "Stack",
			props: { gap: 4 },
			children: ["summary", "runs"],
		},
		summary: {
			type: "KeyValuePanel",
			props: {
				variant: "plain",
				columns: 1,
				items: [
					{ label: "Runs shown", value: { $state: "/json/runs/length" } },
				],
			},
			children: [],
		},
		runs: {
			type: "DataTable",
			props: {
				data: { $state: "/json/runs" },
				columns: [
					{
						field: "skillSlug",
						header: "Skill",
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
						field: "startedAt",
						header: "Started",
						format: "date",
						sortable: true,
					},
					{
						field: "completedAt",
						header: "Finished",
						format: "date",
						sortable: true,
					},
				],
			},
			children: [],
		},
	},
};

// Binds skills/runWorkflowStatus output: one SkillRun. Leads with status and
// timing, then what the run produced (result.published.artifactId when the
// workflow published a deliverable) or the error text when it needs attention.
export const SKILL_WORKFLOW_STATUS_LAYOUT_SPEC: Record<string, JsonValue> = {
	root: "shell",
	elements: {
		shell: {
			type: "Stack",
			props: { gap: 4 },
			children: ["summary", "outcome"],
		},
		summary: {
			type: "KeyValuePanel",
			props: {
				variant: "plain",
				columns: 3,
				items: [
					{ label: "Status", value: { $state: "/json/status" } },
					{ label: "Started", value: { $state: "/json/startedAt" } },
					{ label: "Finished", value: { $state: "/json/completedAt" } },
				],
			},
			children: [],
		},
		outcome: {
			type: "KeyValuePanel",
			props: {
				variant: "plain",
				columns: 1,
				items: [
					{
						label: "Published deliverable",
						value: { $state: "/json/result/published/artifactId" },
						description: "Filled in when the run published its result.",
					},
					{
						label: "What went wrong",
						value: { $state: "/json/error" },
						description: "Filled in when the run needs attention.",
					},
				],
			},
			children: [],
		},
	},
};
