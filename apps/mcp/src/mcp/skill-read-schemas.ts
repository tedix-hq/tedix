import { skillsContract } from "@tedix/api-contract/contracts/cognitive-skills";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { RecordArtifactInputSchema } from "@tedix/api-contract/schemas/cognitive-runtime-artifacts";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import { withoutTediId } from "./aggregate-tedis-shared";

export const RECORD_ARTIFACT_SCHEMA = zodToToolInputJsonSchema(
	RecordArtifactInputSchema.omit({ tediId: true }),
);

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

export const READ_SKILL_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		id: { type: "string" },
		slug: { type: "string" },
	},
	additionalProperties: false,
};

export const READ_RESOURCE_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		uri: { type: "string" },
	},
	required: ["uri"],
	additionalProperties: false,
};

export const LIST_SKILLS_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		limit: { type: "number", minimum: 1, maximum: 50 },
		appId: { type: "string" },
		appSlug: { type: "string" },
		lifecycleState: {
			type: "string",
			enum: ["draft", "active", "proven", "crystallized", "stale", "archived"],
		},
	},
	additionalProperties: false,
};

export const RUN_SKILL_WORKFLOW_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(procedureInputSchema(skillsContract.runWorkflow)),
);

const DRAFT_SKILL_PROPERTIES: NonNullable<ToolInputJsonSchema["properties"]> = {
	title: { type: "string" },
	description: { type: "string" },
	content: { type: "string" },
	summary: { type: "string" },
	files: { type: "object", additionalProperties: { type: "string" } },
	appId: { type: "string" },
	appSlug: { type: "string" },
	toolSlugs: {
		type: "array",
		items: { type: "string" },
		description:
			"App tool slugs. SKILL.md metadata.io.modelcontextprotocol/tools is also parsed.",
	},
};

export const VALIDATE_SKILL_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		...DRAFT_SKILL_PROPERTIES,
	},
	additionalProperties: false,
};

export const PREVIEW_SKILL_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		id: { type: "string" },
		slug: { type: "string" },
		domain: { type: "string" },
		inputSchema: { type: "object", additionalProperties: true },
		visibility: { type: "string", enum: ["private", "shared", "org"] },
		agentSkillsFormat: { type: "string" },
		r2Path: { type: "string" },
		toolIds: {
			anyOf: [{ type: "array", items: { type: "string" } }, { type: "string" }],
		},
		tags: {
			anyOf: [{ type: "array", items: { type: "string" } }, { type: "string" }],
		},
		audience: { type: "array", items: { type: "string" } },
		preconditions: {
			type: "object",
			properties: {
				requires: { type: "array", items: { type: "string" } },
				notWhen: { type: "array", items: { type: "string" } },
				validUntil: { type: "string" },
				staleSince: { type: "string" },
			},
			additionalProperties: false,
		},
		lifecycleState: {
			type: "string",
			enum: ["draft", "active", "proven", "crystallized", "stale", "archived"],
		},
		...DRAFT_SKILL_PROPERTIES,
	},
	additionalProperties: false,
};

export const REPAIR_SKILL_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		id: { type: "string" },
		slug: { type: "string" },
		dryRun: { type: "boolean" },
	},
	additionalProperties: false,
};

export const PROMOTE_SKILL_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(procedureInputSchema(skillsContract.promote));

export const LIST_PROMOTION_CANDIDATES_SCHEMA: ToolInputJsonSchema = (() => {
	const schema = zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.listPromotionCandidates),
	);
	return withoutTediId(schema);
})();

export const PROPOSE_SKILL_SCHEMA: ToolInputJsonSchema = (() => {
	const schema = zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.proposeWorkshop),
	);
	return withoutTediId(schema);
})();

export const MINE_SKILL_CANDIDATES_SCHEMA: ToolInputJsonSchema = (() => {
	const schema = zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.mineCandidates),
	);
	return withoutTediId(schema);
})();

export const GET_SKILL_PORTFOLIO_BALANCE_SCHEMA: ToolInputJsonSchema = (() => {
	const schema = zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.portfolioBalance),
	);
	// Always org-wide through the aggregate: org-scoped skills have no tediId
	// and a tedi filter would silently miss them (see the WS6 portfolio metric).
	return withoutTediId(schema);
})();

export const PROPOSE_SKILL_WORKFLOW_IMPROVEMENT_SCHEMA: ToolInputJsonSchema =
	(() => {
		const schema = zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.proposeWorkflowImprovement),
		);
		return withoutTediId(schema);
	})();

export const INSPECT_SKILL_WORKFLOW_IMPROVEMENT_SCHEMA: ToolInputJsonSchema =
	(() => {
		const schema = zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.inspectWorkflowImprovement),
		);
		return withoutTediId(schema);
	})();

export const ACTIVATE_SKILL_WORKFLOW_IMPROVEMENT_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.activateWorkflowImprovement),
	);

export const REQUEST_SKILL_DRAFT_PROMOTION_SCHEMA: ToolInputJsonSchema =
	withoutTediId(
		zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.requestDraftPromotion),
		),
	);

export const INSPECT_SKILL_PROPOSAL_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.inspectWorkshop),
	);

export const REVISE_SKILL_PROPOSAL_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(procedureInputSchema(skillsContract.reviseWorkshop));

export const APPLY_SKILL_PROPOSAL_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(procedureInputSchema(skillsContract.applyWorkshop));

export const REJECT_SKILL_PROPOSAL_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(procedureInputSchema(skillsContract.rejectWorkshop));

export const QUARANTINE_SKILL_PROPOSAL_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.quarantineWorkshop),
	);

export const AUDIT_LOW_QUALITY_SKILLS_SCHEMA: ToolInputJsonSchema = (() => {
	const schema = zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.auditLowQuality),
	);
	return withoutTediId(schema);
})();

export const AUDIT_SKILL_TOOL_COVERAGE_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		appId: { type: "string" },
		appSlug: { type: "string" },
		limit: { type: "integer", minimum: 1, maximum: 500 },
		summary: { type: "boolean" },
	},
	additionalProperties: false,
};

export const SKILL_RUN_ID_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: { type: "string" },
	},
	required: ["runId"],
	additionalProperties: false,
};

export const SKILL_WORKFLOW_HISTORY_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.runWorkflowHistory),
	),
);

export const SKILL_WORKFLOW_RETRY_CANDIDATES_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.listWorkflowRetryCandidates),
	);

export const SKILL_LIST_ORG_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(procedureInputSchema(skillsContract.listByOrg)),
);

export const SKILL_WORKFLOW_CANCEL_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.runWorkflowCancel),
	),
);

export const SKILL_WORKFLOW_INSPECT_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.inspectWorkflowRun),
	),
);

export const SKILL_WORKFLOW_STEPS_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.listWorkflowSteps),
	),
);

export const SKILL_WORKFLOW_TOOL_CALLS_SCHEMA: ToolInputJsonSchema =
	withoutTediId(
		zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.listWorkflowToolCalls),
		),
	);

export const SKILL_WORKFLOW_REVISIONS_SCHEMA: ToolInputJsonSchema =
	withoutTediId(
		zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.listWorkflowRevisions),
		),
	);

export const SKILL_WORKFLOW_REVISION_SCHEMA: ToolInputJsonSchema =
	withoutTediId(
		zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.getWorkflowRevision),
		),
	);

export const SKILL_WORKFLOW_COMPARE_REVISIONS_SCHEMA: ToolInputJsonSchema =
	withoutTediId(
		zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.compareWorkflowRevisions),
		),
	);

export const SKILL_WORKFLOW_RELIABILITY_SCHEMA: ToolInputJsonSchema =
	withoutTediId(
		zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.getWorkflowReliability),
		),
	);
export const SKILL_WORKFLOW_SCHEDULES_SCHEMA: ToolInputJsonSchema =
	withoutTediId(
		zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.listWorkflowSchedules),
		),
	);

export const SKILL_WORKFLOW_PAUSE_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(procedureInputSchema(skillsContract.pauseWorkflow)),
);

export const SKILL_WORKFLOW_RESUME_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(procedureInputSchema(skillsContract.resumeWorkflow)),
);

export const SKILL_WORKFLOW_RESTART_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.restartWorkflow),
	),
);

export const SKILL_WORKFLOW_APPROVE_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.approveWorkflow),
	),
);

export const SKILL_WORKFLOW_RETIRE_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.retireUnstartedWorkflow),
	),
);

export const SKILL_WORKFLOW_REJECT_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(procedureInputSchema(skillsContract.rejectWorkflow)),
);

export const SKILL_WORKFLOW_EVENT_SCHEMA: ToolInputJsonSchema = withoutTediId(
	zodToToolInputJsonSchema(
		procedureInputSchema(skillsContract.runWorkflowSendEvent),
	),
);

export const SKILL_RUN_ARTIFACT_LIST_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: { type: "string" },
		skillId: { type: "string" },
		limit: { type: "integer", minimum: 1, maximum: 1000, default: 200 },
		offset: { type: "integer", minimum: 0, default: 0 },
	},
	required: ["runId"],
	additionalProperties: false,
};

export const SKILL_RUN_ARTIFACT_GET_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: { type: "string" },
		path: { type: "string" },
		skillId: { type: "string" },
		mediaUrl: {
			type: "boolean",
			description:
				"Return a short-lived signed URL serving the decoded media (browser-viewable image/video) instead of raw base64-in-JSON content.",
		},
		mediaInline: {
			type: "boolean",
			description:
				"Return decoded media as mediaBase64 plus mediaMimeType for session-authenticated in-app rendering.",
		},
	},
	required: ["runId", "path"],
	additionalProperties: false,
};
