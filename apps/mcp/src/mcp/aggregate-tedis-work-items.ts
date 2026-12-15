// Artifact-neutral Work factory tools plus graph and source reads.
import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { dispatcherHealthContract } from "@tedix/api-contract/contracts/dispatcher-health";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	DESTRUCTIVE,
	MUTATING,
	READ_ONLY,
	type TediToolSpec,
} from "./aggregate-tedis-shared";

const WORK_ITEM_RELATION_TYPE_ENUM = ["blocks", "duplicates", "references"];

const WORK_ITEMS_LIST_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.list),
);

const WORK_ITEM_ID_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: { id: { type: "string", format: "uuid" } },
	required: ["id"],
	additionalProperties: false,
};

const WORK_ITEM_CREATE_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.create),
);

const WORK_ITEM_COMMENT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.addComment),
);

const START_ATTEMPT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.startAttempt),
);
const HEARTBEAT_ATTEMPT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.heartbeatAttempt),
);
const SETTLE_ATTEMPT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.settleAttempt),
);
const LIST_ATTEMPTS_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.listAttempts),
);
const LIST_ATTEMPT_STEPS_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.listAttemptSteps),
);
const SEND_ATTEMPT_MESSAGE_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.sendAttemptMessage),
);
const STOP_ATTEMPT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.stopAttempt),
);
const PAUSE_ATTEMPT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.pauseAttempt),
);
const RESUME_ATTEMPT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.resumeAttempt),
);
const GET_READINESS_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.getReadiness),
);
const SUBMIT_EVIDENCE_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.submitEvidence),
);
const COMPLETE_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.complete),
);
const LIST_EVIDENCE_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.listEvidence),
);
const LIST_COMMENTS_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.listComments),
);
const WAIT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.wait),
);
const LIST_EVENTS_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.listEvents),
);
const REPORT_DISPATCHER_HEALTH_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.report),
);
const LIST_RUNNER_THROUGHPUT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.listRunnerThroughput),
);
const LIST_DISPATCHER_HEALTH_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.list),
);
const GET_RUNNER_POLICY_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.getRunnerPolicy),
);
const LIST_RUNNER_POLICY_REVISIONS_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.listRunnerPolicyRevisions),
);
const SET_RUNNER_POLICY_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.setRunnerPolicy),
);
const GET_RUNNER_RULES_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(dispatcherHealthContract.getRunnerRules),
);

const WORK_ITEM_RELATION_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		id: { type: "string", format: "uuid" },
		toWorkItemId: { type: "string", format: "uuid" },
		relationType: { type: "string", enum: WORK_ITEM_RELATION_TYPE_ENUM },
		metadata: { type: "object", additionalProperties: true },
	},
	required: ["id", "toWorkItemId", "relationType"],
	additionalProperties: false,
};

const GET_WORK_GRAPH_HEALTH_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(workItemsContract.getWorkGraphHealth),
	);
const RUN_WORK_GRAPH_STEWARD_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(workItemsContract.runWorkGraphSteward),
	);
const GET_ORG_GRAPH_HEALTH_SCHEMA: ToolInputJsonSchema =
	zodToToolInputJsonSchema(
		procedureInputSchema(workItemsContract.getOrgGraphHealth),
	);
const ATTACH_SOURCE_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.attachWorkItemSource),
);
const LIST_SOURCES_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.listWorkItemSources),
);
const RECONCILE_SOURCES_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.reconcileWorkItemSources),
);
export const WORK_ITEM_TOOLS: TediToolSpec[] = [
	{
		name: "report_dispatcher_health",
		remoteName: "report_dispatcher_health",
		description:
			"Replace this organization's current sanitized health report for one local dispatcher lane.",
		inputSchema: REPORT_DISPATCHER_HEALTH_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "dispatcherHealth/report",
		includeTediIdParam: false,
	},
	{
		name: "list_dispatcher_health",
		remoteName: "list_dispatcher_health",
		description:
			"List current local dispatcher lane health for this organization, including server report age and staleness.",
		inputSchema: LIST_DISPATCHER_HEALTH_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/list",
		includeTediIdParam: false,
	},
	{
		name: "list_runner_throughput",
		remoteName: "list_runner_throughput",
		description:
			"List a machine's recent hourly lane throughput and observed awake time for this organization.",
		inputSchema: LIST_RUNNER_THROUGHPUT_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/listRunnerThroughput",
		includeTediIdParam: false,
	},
	{
		name: "get_runner_policy",
		remoteName: "get_runner_policy",
		description: "Read the organization's current runner policy.",
		inputSchema: GET_RUNNER_POLICY_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/getRunnerPolicy",
		includeTediIdParam: false,
	},
	{
		name: "list_runner_policy_revisions",
		remoteName: "list_runner_policy_revisions",
		description: "List runner policy revisions and who saved them and when.",
		inputSchema: LIST_RUNNER_POLICY_REVISIONS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/listRunnerPolicyRevisions",
		includeTediIdParam: false,
	},
	{
		name: "set_runner_policy",
		remoteName: "set_runner_policy",
		description: "Save the organization's runner policy as an owner.",
		inputSchema: SET_RUNNER_POLICY_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "dispatcherHealth/setRunnerPolicy",
		includeTediIdParam: false,
	},
	{
		name: "get_runner_rules",
		remoteName: "get_runner_rules",
		description:
			"Read the runner rules every organization inherits: the text each local runner briefs its runs with, and its published version. An organization's own rules skill adds to it.",
		inputSchema: GET_RUNNER_RULES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "dispatcherHealth/getRunnerRules",
		includeTediIdParam: false,
	},
	{
		name: "list_work_items",
		remoteName: "list_work_items",
		description: "List this tedi's organization Work Items.",
		inputSchema: WORK_ITEMS_LIST_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/list",
		// This is an organization-scoped projection. The selected aggregate
		// tedi authenticates the caller but is not part of the list contract.
		includeTediIdParam: false,
		requiresHydratedTedi: true,
	},
	{
		name: "get_work_items_by_id",
		remoteName: "get_work_items_by_id",
		description:
			"Read Work Item comments, bounded evidence and provider records. Use before evidence review.",
		inputSchema: WORK_ITEM_ID_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/getById",
	},
	{
		name: "get_work_graph_health",
		remoteName: "get_work_graph_health",
		description:
			"Deterministic coherence report over this org's Work Item/project graph. Read-only; each scan is windowed and `truncated` flags a cap hit.",
		inputSchema: GET_WORK_GRAPH_HEALTH_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/getWorkGraphHealth",
		includeTediIdParam: false,
	},
	{
		name: "run_work_graph_steward",
		remoteName: "run_work_graph_steward",
		description:
			"Detect then (when `apply` is true) SAFELY repair the org work graph: link near-duplicate clusters, transition long-idle unclaimed items to `stale`, and leave `steward_flag` comments on naming/orphan findings. Never cancels a duplicate, deletes, or rewrites titles. `apply=false` (default) previews. Idempotent across re-runs.",
		inputSchema: RUN_WORK_GRAPH_STEWARD_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "workItems/runWorkGraphSteward",
		includeTediIdParam: false,
	},
	{
		name: "get_org_graph_health",
		remoteName: "get_org_graph_health",
		description:
			"Blocked-work dependency analysis over this org's `blocks` graph — the planning-layer 'digital twin' read. Surfaces root blockers (chain heads ranked by transitive downstream impact, via a recursive CTE) with their owners, the blocker tedis holding up the most work (who to unblock first), and a best-effort capability-stall rollup by value-stream/pace-layer. Sibling of get_work_graph_health (coherence) but for dependency stalls. Read-only, org-scoped, cycle-safe, capped.",
		inputSchema: GET_ORG_GRAPH_HEALTH_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/getOrgGraphHealth",
		includeTediIdParam: false,
	},
	{
		name: "attach_work_item_source",
		remoteName: "attach_work_item_source",
		description:
			"Attach an external source (Notion page, Gmail thread, Drive file) to a project or Work Item as a source-graph edge. Stores IDENTITY only — provider, external id, url, title, and a caller-computed content hash — never the source content, so the connector stays the system of record. Idempotent: re-attaching an unchanged hash refreshes the freshness check, a moved hash flags the source changed, and a tombstoned source is revived.",
		inputSchema: ATTACH_SOURCE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/attachWorkItemSource",
	},
	{
		name: "list_work_item_sources",
		remoteName: "list_work_item_sources",
		description:
			"List the external sources attached to a project or Work Item, with a freshness report (counts by state, oldest check, never-checked). Tombstoned sources are excluded by default so a brief never renders a dead link.",
		inputSchema: LIST_SOURCES_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/listWorkItemSources",
	},
	{
		name: "reconcile_work_item_sources",
		remoteName: "reconcile_work_item_sources",
		description:
			"Reconcile attached sources against what a sweep observed. Pass EVERY external id seen for the provider: anything attached and absent is marked missing, then tombstoned once it has stayed missing past the grace window. Absence means deletion, so never call this with a partial result set — skip the provider instead. Supports dryRun.",
		inputSchema: RECONCILE_SOURCES_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/reconcileWorkItemSources",
	},
	{
		name: "create_org_work_item",
		remoteName: "create_org_work_item",
		description:
			"Create a provider-neutral Tedix Work Item from conversation, planning, or execution evidence. Purpose context is required: supply objectiveId, inherit it from projectId/parentWorkItemId, or supply maintenance/incident/hygiene workClass plus purposeExceptionExpiresAt no more than 30 days out.",
		inputSchema: WORK_ITEM_CREATE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/create",
		// The create input is strict and has no tediId; the owner is explicit.
		includeTediIdParam: false,
	},
	{
		name: "add_work_item_comment",
		remoteName: "add_work_item_comment",
		description:
			"Append human-readable discussion to a Work Item. Lifecycle state belongs to immutable events, attempts, and evidence.",
		inputSchema: WORK_ITEM_COMMENT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/addComment",
		staticParams: { authorType: "tedi" },
		tediIdDefaultParams: ["authorId"],
	},
	{
		name: "get_work_item_readiness",
		remoteName: "get_work_item_readiness",
		description:
			"Derive whether a Work Item is ready from disposition, dependencies, capabilities, authority, budget, resources, and live attempts.",
		inputSchema: GET_READINESS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/getReadiness",
		includeTediIdParam: false,
	},
	{
		name: "start_work_attempt",
		remoteName: "start_work_attempt",
		description:
			"Atomically start a fenced execution attempt for this tedi after readiness admission.",
		inputSchema: START_ATTEMPT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/startAttempt",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "heartbeat_work_attempt",
		remoteName: "heartbeat_work_attempt",
		description:
			"Renew the lease of the caller's active fenced Attempt; a run must call this periodically while it works so the Attempt does not go stale. A CONFLICT (STALE_ATTEMPT) response is terminal for this Attempt: stop this run immediately and never call this heartbeat again for it. Read the Work Item before requesting a new Attempt.",
		inputSchema: HEARTBEAT_ATTEMPT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/heartbeatAttempt",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "settle_work_attempt",
		remoteName: "settle_work_attempt",
		description:
			"Settle or durably park the exact fenced attempt without completing the Work Item outcome.",
		inputSchema: SETTLE_ATTEMPT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/settleAttempt",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "list_work_item_attempts",
		remoteName: "list_work_item_attempts",
		description: "List immutable execution attempts for one Work Item.",
		inputSchema: LIST_ATTEMPTS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/listAttempts",
		includeTediIdParam: false,
	},
	{
		name: "list_work_attempt_steps",
		remoteName: "list_work_attempt_steps",
		description:
			"Watch a run on a Work Item: read its steps, oldest first, and the messages sent to it. Without attemptId it reads the newest run; `live` says whether the run is still in progress.",
		inputSchema: LIST_ATTEMPT_STEPS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/listAttemptSteps",
		includeTediIdParam: false,
	},
	{
		name: "send_work_attempt_message",
		remoteName: "send_work_attempt_message",
		description:
			"Send a follow-up to the live run or answer an open question from the newest ended run on a Work Item you own, steward or created. A live follow-up is applied after the current turn ends, or right away if interrupt is set. An answer to an ended run resumes its session on a fresh Attempt.",
		inputSchema: SEND_ATTEMPT_MESSAGE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/sendAttemptMessage",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "stop_work_attempt",
		remoteName: "stop_work_attempt",
		description:
			"Stop the run in progress on a Work Item you own or steward. The runner ends the agent and settles the Attempt as cancelled. Fails when no run is in progress.",
		inputSchema: STOP_ATTEMPT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/stopAttempt",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "pause_work_attempt",
		remoteName: "pause_work_attempt",
		description:
			"Pause the running Attempt on a Work Item with a reason. It keeps its identity and session, its runner keeps the checkout, heartbeats are refused until it resumes, and it does not count against the failure limit. The Attempt's own agent or the Work Item's owner or steward may pause it.",
		inputSchema: PAUSE_ATTEMPT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/pauseAttempt",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "resume_work_attempt",
		remoteName: "resume_work_attempt",
		description:
			"Resume your own paused Attempt on the same Work version and renew its lease. Refused when the Work changed since the pause.",
		inputSchema: RESUME_ATTEMPT_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/resumeAttempt",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "submit_work_evidence",
		remoteName: "submit_work_evidence",
		description:
			"Submit typed evidence from the exact active attempt against one acceptance claim.",
		inputSchema: SUBMIT_EVIDENCE_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/submitEvidence",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "complete_work_item",
		remoteName: "complete_work_item",
		description:
			"Complete an accepted Work Item once its Attempt has settled. Settled means done: no evidence count or review stands in front of completion.",
		inputSchema: COMPLETE_WORK_ITEM_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/complete",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
	},
	{
		name: "list_work_evidence",
		remoteName: "list_work_evidence",
		description: "List evidence and verifier dispositions for one Work Item.",
		inputSchema: LIST_EVIDENCE_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/listEvidence",
		includeTediIdParam: false,
	},
	{
		name: "list_work_item_comments",
		remoteName: "list_work_item_comments",
		description:
			"Read older comments of one Work Item. Pass commentsNextCursor from the previous page; omit it for the newest page.",
		inputSchema: LIST_COMMENTS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/listComments",
		includeTediIdParam: false,
	},
	{
		name: "wait_work_item",
		remoteName: "wait_work_item",
		description:
			"Wait up to 25 seconds for new Work events, run messages or answers. Omit cursor to start from now; preserve the returned cursor for the next call. Returns changed record IDs or reason timeout. Read those records for their canonical content.",
		inputSchema: WAIT_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/wait",
		includeTediIdParam: false,
	},
	{
		name: "list_work_item_events",
		remoteName: "list_work_item_events",
		description: "Read the append-only Work Item lifecycle event stream.",
		inputSchema: LIST_EVENTS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/listEvents",
		includeTediIdParam: false,
	},
	{
		name: "link_work_items",
		remoteName: "link_work_items",
		description:
			"Relate two Work Items as blockers, duplicates, or references.",
		inputSchema: WORK_ITEM_RELATION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/addRelation",
	},
];
