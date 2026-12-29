import { skillsContract } from "@tedix/api-contract/contracts/cognitive-skills";
import { OsScheduleListInputSchema } from "@tedix/api-contract/schemas/os-workspace-schedules";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	DESTRUCTIVE,
	MUTATING,
	READ_ONLY,
	type TediToolSpec,
	withoutTediId,
} from "./aggregate-tedis-shared";
import { SKILL_WORKSHOP_TOOLS } from "./aggregate-tedis-skill-workshop";
import {
	RECORD_ARTIFACT_SCHEMA,
	RUN_SKILL_WORKFLOW_SCHEMA,
	SKILL_LIST_ORG_SCHEMA,
	SKILL_RUN_ARTIFACT_GET_SCHEMA,
	SKILL_RUN_ARTIFACT_LIST_SCHEMA,
	SKILL_RUN_ID_SCHEMA,
	SKILL_WORKFLOW_APPROVE_SCHEMA,
	SKILL_WORKFLOW_CANCEL_SCHEMA,
	SKILL_WORKFLOW_COMPARE_REVISIONS_SCHEMA,
	SKILL_WORKFLOW_EVENT_SCHEMA,
	SKILL_WORKFLOW_HISTORY_SCHEMA,
	SKILL_WORKFLOW_INSPECT_SCHEMA,
	SKILL_WORKFLOW_PAUSE_SCHEMA,
	SKILL_WORKFLOW_REJECT_SCHEMA,
	SKILL_WORKFLOW_RELIABILITY_SCHEMA,
	SKILL_WORKFLOW_RESTART_SCHEMA,
	SKILL_WORKFLOW_RESUME_SCHEMA,
	SKILL_WORKFLOW_RETIRE_SCHEMA,
	SKILL_WORKFLOW_RETRY_CANDIDATES_SCHEMA,
	SKILL_WORKFLOW_REVISIONS_SCHEMA,
	SKILL_WORKFLOW_REVISION_SCHEMA,
	SKILL_WORKFLOW_SCHEDULES_SCHEMA,
	SKILL_WORKFLOW_STEPS_SCHEMA,
	SKILL_WORKFLOW_TOOL_CALLS_SCHEMA,
} from "./skill-read-schemas";
import {
	SKILL_WORKFLOW_HISTORY_LAYOUT_SPEC,
	SKILL_WORKFLOW_STATUS_LAYOUT_SPEC,
} from "./skill-workflow-layout-specs";

export const SKILL_WORKFLOW_TOOLS: TediToolSpec[] = [
	{
		name: "record_artifact",
		remoteName: "record_artifact",
		description:
			"Publish an openable, tedi-owned artifact with an optional inline body. Ownership is injected from this tedi namespace.",
		inputSchema: RECORD_ARTIFACT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "cognitiveRuntime/recordArtifact",
		allowExplicitTediId: false,
	},
	...SKILL_WORKSHOP_TOOLS,
	{
		name: "run_skill_workflow",
		remoteName: "run_skill_workflow",
		description:
			"Start the automation (scripts/workflow.ts) attached to one of this tedi's skills.",
		inputSchema: RUN_SKILL_WORKFLOW_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "skills/runWorkflow",
	},
	{
		name: "get_skill_workflow_status",
		remoteName: "get_skill_workflow_status",
		description: "Read status, output, and error information for a skill run.",
		inputSchema: SKILL_RUN_ID_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/runWorkflowStatus",
		layoutId: "skill-workflow-run-status",
		layoutSpec: SKILL_WORKFLOW_STATUS_LAYOUT_SPEC,
		widgetDescription:
			"Where one skill run stands: its current status, when it started and finished, what it published, and anything that needs attention.",
	},
	{
		name: "list_skill_workflow_history",
		remoteName: "list_skill_workflow_history",
		description:
			"List recent skill automation runs for this tedi as compact timeline summaries.",
		inputSchema: SKILL_WORKFLOW_HISTORY_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/runWorkflowHistory",
		layoutId: "skill-workflow-history",
		layoutSpec: SKILL_WORKFLOW_HISTORY_LAYOUT_SPEC,
		widgetDescription:
			"Recent skill automation runs for this tedi, showing which skill ran, how each run went, and when it started and finished.",
	},
	{
		name: "list_skill_workflow_retry_candidates",
		remoteName: "list_skill_workflow_retry_candidates",
		description:
			"List failed automation runs whose canonical engine state was reconciled and is eligible for an epoch-bound restart. Use this inbox instead of inferring retries from generic history.",
		inputSchema: SKILL_WORKFLOW_RETRY_CANDIDATES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/listWorkflowRetryCandidates",
	},
	{
		name: "list_org_skills",
		remoteName: "list_org_skills",
		description:
			"List ALL of this organization's skills — including org-scoped rows (tediId null) that list_skills cannot see. Built for automation-sandbox analytics: the flow-ephemeral adoption cohort is org-scoped, so it is countable only through this org-wide lens. Pass summary:true for compact rows (content becomes a marked preview, files null) and filter tags client-side.",
		inputSchema: SKILL_LIST_ORG_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/listByOrg",
	},
	{
		name: "inspect_skill_workflow_run",
		remoteName: "inspect_skill_workflow_run",
		description:
			"Inspect one automation run with pinned revision hashes, artifact inventory, durable step attempts, and MCP tool-call receipts.",
		inputSchema: SKILL_WORKFLOW_INSPECT_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/inspectWorkflowRun",
	},
	{
		name: "get_workflow_step_tedi_activity",
		remoteName: "get_workflow_step_tedi_activity",
		description:
			"Read recorded tedi actions and final result for one exact workflow call receipt. Requires a verified canonical task link; historical unlinked activity is unavailable.",
		inputSchema: withoutTediId(
			zodToToolInputJsonSchema(
				procedureInputSchema(skillsContract.getWorkflowStepTediActivity),
			),
		),
		annotations: READ_ONLY,
		rpcEndpoint: "skills/getWorkflowStepTediActivity",
	},
	{
		name: "list_skill_workflow_steps",
		remoteName: "list_skill_workflow_steps",
		description:
			"List durable automation step attempts, retries, rollbacks, sleeps, and event waits for one run.",
		inputSchema: SKILL_WORKFLOW_STEPS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/listWorkflowSteps",
	},
	{
		name: "list_skill_workflow_tool_calls",
		remoteName: "list_skill_workflow_tool_calls",
		description:
			"List MCP tool-call receipts, stable step identity, attempts, and idempotency keys for one automation run.",
		inputSchema: SKILL_WORKFLOW_TOOL_CALLS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/listWorkflowToolCalls",
	},
	{
		name: "list_skill_workflow_revisions",
		remoteName: "list_skill_workflow_revisions",
		description:
			"List saved skill versions and automation revisions observed on executed runs.",
		inputSchema: SKILL_WORKFLOW_REVISIONS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/listWorkflowRevisions",
	},
	{
		name: "get_saved_skill_version",
		remoteName: "get_saved_skill_version",
		description:
			"Read the instructions and files saved in an earlier version of this tedi's skill.",
		inputSchema: withoutTediId(
			zodToToolInputJsonSchema(
				procedureInputSchema(skillsContract.getSavedVersion),
			),
		),
		annotations: READ_ONLY,
		rpcEndpoint: "skills/getSavedVersion",
	},
	{
		name: "restore_saved_skill_version",
		remoteName: "restore_saved_skill_version",
		description:
			"Save earlier instructions and files as a new version of this tedi's written skill. Requires the current version number.",
		inputSchema: withoutTediId(
			zodToToolInputJsonSchema(
				procedureInputSchema(skillsContract.restoreSavedVersion),
			),
		),
		annotations: MUTATING,
		rpcEndpoint: "skills/restoreSavedVersion",
	},
	{
		name: "get_skill_workflow_revision",
		remoteName: "get_skill_workflow_revision",
		description:
			"Read the pinned automation source (scripts/workflow.ts) and SKILL.md revision from one executed run.",
		inputSchema: SKILL_WORKFLOW_REVISION_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/getWorkflowRevision",
	},
	{
		name: "compare_skill_workflow_revisions",
		remoteName: "compare_skill_workflow_revisions",
		description:
			"Compare pinned automation (scripts/workflow.ts) and SKILL.md revisions from two executed runs.",
		inputSchema: SKILL_WORKFLOW_COMPARE_REVISIONS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/compareWorkflowRevisions",
	},
	{
		name: "get_skill_workflow_reliability",
		remoteName: "get_skill_workflow_reliability",
		description:
			"Aggregate bounded recent run outcomes, durations, retries, rollbacks, tool calls, and failing steps.",
		inputSchema: SKILL_WORKFLOW_RELIABILITY_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/getWorkflowReliability",
	},
	{
		name: "archive_skill",
		remoteName: "archive_skill",
		description:
			"Owner/admin only. Archive one skill while preserving its prior state.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.archive),
		),
		annotations: MUTATING,
		rpcEndpoint: "skills/archive",
	},
	{
		name: "archive_skills",
		remoteName: "archive_skills",
		description:
			"Owner/admin only. Archive up to 50 skills sequentially; earlier successes remain applied on failure.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.archiveMany),
		),
		annotations: MUTATING,
		rpcEndpoint: "skills/archiveMany",
	},
	{
		name: "restore_skill",
		remoteName: "restore_skill",
		description:
			"Owner/admin only. Restore the complete saved state of an unchanged archived skill.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.restore),
		),
		annotations: MUTATING,
		rpcEndpoint: "skills/restore",
	},
	{
		name: "remove_skill_schedule",
		remoteName: "remove_skill_schedule",
		description:
			"Owner/admin only. Remove a skill's schedule from its manifest and delete its timer; already dispatched runs continue.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(skillsContract.removeSchedule),
		),
		annotations: MUTATING,
		rpcEndpoint: "skills/removeSchedule",
	},
	{
		name: "list_skill_workflow_schedules",
		remoteName: "list_skill_workflow_schedules",
		description:
			"List this tedi's manifest-owned automation schedules, optionally narrowed by skill id or slug.",
		inputSchema: SKILL_WORKFLOW_SCHEDULES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/listWorkflowSchedules",
	},
	{
		name: "list_schedules",
		remoteName: "list_schedules",
		description:
			"List your scheduled tasks and skills together with scheduled runs of apps you can build. Use nextPage to continue, even when a page has no visible items.",
		inputSchema: zodToToolInputJsonSchema(OsScheduleListInputSchema),
		annotations: READ_ONLY,
		rpcEndpoint: "osWorkspaces/schedules/listAll",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "cancel_skill_workflow",
		remoteName: "cancel_skill_workflow",
		description: "Cancel an active skill run.",
		inputSchema: SKILL_WORKFLOW_CANCEL_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "skills/runWorkflowCancel",
	},
	{
		name: "start_work_item_watch",
		remoteName: "start_work_item_watch",
		description:
			"Start a durable watch on one Work Item's status (flow.watch): checks every N seconds until the until rule matches, maxChecks is reached or the deadline passes. Returns { runId } at once; read the outcome with get_skill_workflow_status. Caps: every >= 15 s, maxChecks <= 100, deadline <= 24 h, 20 open watches per organization.",
		inputSchema: withoutTediId(
			zodToToolInputJsonSchema(
				procedureInputSchema(skillsContract.startWorkItemWatch),
			),
		),
		annotations: MUTATING,
		rpcEndpoint: "skills/startWorkItemWatch",
	},
	{
		name: "check_work_item_watch",
		remoteName: "check_work_item_watch",
		description:
			"Internal status read for a running flow.watch: returns the watched Work Item's disposition after re-checking the starter's access. Only a flow.watch run can call it.",
		inputSchema: withoutTediId(
			zodToToolInputJsonSchema(
				procedureInputSchema(skillsContract.checkWorkItemWatch),
			),
		),
		annotations: READ_ONLY,
		rpcEndpoint: "skills/checkWorkItemWatch",
	},
	{
		name: "pause_skill_workflow",
		remoteName: "pause_skill_workflow",
		description: "Pause an active skill run at a durable boundary.",
		inputSchema: SKILL_WORKFLOW_PAUSE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/pauseWorkflow",
	},
	{
		name: "resume_skill_workflow",
		remoteName: "resume_skill_workflow",
		description: "Resume a paused skill run.",
		inputSchema: SKILL_WORKFLOW_RESUME_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "skills/resumeWorkflow",
	},
	{
		name: "restart_skill_workflow",
		remoteName: "restart_skill_workflow",
		description:
			"Restart a skill run from the beginning or a named execution-engine step occurrence. For an ambiguous pending/unknown receipt, an operator may set abortUnknown=true with a reason after verifying its reserved epoch never started; Tedix burns that exact epoch as a canceled submission/run without invoking the engine, retries must reuse the exact restartId/from/reason, and the retired engine instance cannot be restarted again—start a new runId.",
		inputSchema: SKILL_WORKFLOW_RESTART_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "skills/restartWorkflow",
	},
	{
		name: "retire_unstarted_skill_workflow",
		remoteName: "retire_unstarted_skill_workflow",
		description:
			"Stop an old run whose accepted restart never began. Never starts or restarts the engine or invokes a model. Requires a terminal engine read, no reserved-epoch start/outcome evidence, exact original restartId/from and an audit reason. Permanently fences late starts. Repeat the same command only to finish an interrupted cancellation record.",
		inputSchema: SKILL_WORKFLOW_RETIRE_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "skills/retireUnstartedWorkflow",
	},
	{
		name: "approve_skill_workflow",
		remoteName: "approve_skill_workflow",
		description: "Approve a skill run human-in-the-loop checkpoint.",
		inputSchema: SKILL_WORKFLOW_APPROVE_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "skills/approveWorkflow",
	},
	{
		name: "reject_skill_workflow",
		remoteName: "reject_skill_workflow",
		description: "Reject a skill run human-in-the-loop checkpoint.",
		inputSchema: SKILL_WORKFLOW_REJECT_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "skills/rejectWorkflow",
	},
	{
		name: "send_skill_workflow_event",
		remoteName: "send_skill_workflow_event",
		description:
			"Deliver a typed event to a skill automation run awaiting step.waitForEvent.",
		inputSchema: SKILL_WORKFLOW_EVENT_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "skills/runWorkflowSendEvent",
	},
	{
		name: "list_skill_run_artifacts",
		remoteName: "list_skill_run_artifacts",
		description: "List artifacts produced by a skill automation run.",
		inputSchema: SKILL_RUN_ARTIFACT_LIST_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/listRunArtifacts",
	},
	{
		name: "get_skill_run_artifact",
		remoteName: "get_skill_run_artifact",
		description: "Read one artifact produced by a skill automation run.",
		inputSchema: SKILL_RUN_ARTIFACT_GET_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "skills/getRunArtifact",
	},
];
