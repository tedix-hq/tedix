import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { RetryHomeRunInputSchema } from "@tedix/api-contract/schemas/kernel-run-control";
import { HOME_RUN_EVENTS_PAGE_MAX } from "@tedix/api-contract/schemas/kernel-run-trace";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	DESTRUCTIVE,
	MUTATING,
	READ_ONLY,
	withCompactView,
	type HomeSurfaceToolSpec,
} from "./home-surface-tool-spec";

const READ_HOME_RUN_SET_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		conversationId: { type: "string", default: "home:main" },
		limit: { type: "integer", minimum: 1, maximum: 100 },
	},
	additionalProperties: false,
};

const READ_HOME_RUN_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: { type: "string", minLength: 1 },
	},
	required: ["runId"],
	additionalProperties: false,
};

const READ_HOME_RUN_EVENTS_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: {
			type: "string",
			minLength: 1,
			description: "Home run id to stream events for.",
		},
		offset: {
			type: "integer",
			minimum: 0,
			description:
				"Resume from this run-local event index. Pass the stream.nextOffset returned by the previous call. Omit or pass 0 to read from the start.",
		},
		tail: {
			type: "integer",
			minimum: 1,
			description:
				"Read the last N events instead of paginating from offset. Mutually exclusive with offset.",
		},
		limit: {
			type: "integer",
			minimum: 1,
			maximum: HOME_RUN_EVENTS_PAGE_MAX,
			description:
				"Maximum events in one offset page (default: the server page size). A run's events carry full payloads and a whole stream routinely exceeds the Code Mode result cap — page with a small limit and resume from stream.nextOffset rather than reading the stream in one call.",
		},
		childRunId: {
			type: "string",
			minLength: 1,
			description:
				"Optional. Scope the stream to a delegated child run's events instead of the parent Home run's own events. The parent runId still gates access.",
		},
		delegatedTediId: {
			type: "string",
			minLength: 1,
			description:
				"Optional. With childRunId, narrows child events to a specific delegated tedi when one child run id is reused across delegates.",
		},
		waitMs: {
			type: "integer",
			minimum: 0,
			maximum: 30000,
			description:
				"Long-poll budget. The read holds open for up to this many ms while the page is EMPTY and the stream is open, and returns as soon as an event lands. It never delays a page that already has events, so a client that is not caught up must still pace its own polls.",
		},
	},
	required: ["runId"],
	additionalProperties: false,
};

const READ_CHILD_RUN_EVIDENCE_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		delegatedTediId: {
			type: "string",
			minLength: 1,
			description: "Tedi id that owns the delegated child run.",
		},
		childRunId: {
			type: "string",
			minLength: 1,
			description: "Delegated child run id recorded on the Home parent run.",
		},
		limit: { type: "integer", minimum: 1, maximum: 500 },
		artifactLimit: { type: "integer", minimum: 1, maximum: 100 },
	},
	required: ["delegatedTediId", "childRunId"],
	additionalProperties: false,
};

const READ_CHILD_RUN_TREE_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		conversationId: { type: "string", default: "home:main" },
		limit: { type: "integer", minimum: 1, maximum: 100 },
	},
	additionalProperties: false,
};

const APPROVE_HOME_PLAN_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: { type: "string", minLength: 1 },
		assignmentIds: {
			type: "array",
			items: { type: "string" },
		},
		dispatch: { type: "boolean" },
		approvalNote: { type: "string", maxLength: 2000 },
	},
	required: ["runId"],
	additionalProperties: false,
};

const RESPOND_HOME_APPROVAL_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: { type: "string", minLength: 1 },
		decision: {
			type: "string",
			enum: ["approve", "reject"],
			description:
				"approve executes/dispatches what the run is waiting on; reject cancels it without executing.",
		},
		assignmentIds: {
			type: "array",
			items: { type: "string" },
			description:
				"Plan proposals only: optional subset of plan assignment ids. Omit to act on all proposed assignments.",
		},
		note: { type: "string", maxLength: 2000 },
	},
	required: ["runId", "decision"],
	additionalProperties: false,
};

const CANCEL_HOME_RUN_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: { type: "string", minLength: 1 },
		reason: { type: "string", minLength: 1, maxLength: 2000 },
		confirmDestructive: {
			type: "boolean",
			description:
				"Set true only when the operator explicitly requested this cancellation. Enables an auditable one-round confirmation for stateless MCP clients.",
		},
	},
	required: ["runId", "reason", "confirmDestructive"],
	additionalProperties: false,
};

const STEER_HOME_RUN_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: { type: "string", minLength: 1 },
		instruction: {
			type: "string",
			minLength: 1,
			maxLength: 4000,
			description:
				"Operator steering instruction to attach to the active Home run/work card.",
		},
	},
	required: ["runId", "instruction"],
	additionalProperties: false,
};

const RETRY_DELEGATION_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		workItemId: { type: "string", minLength: 1 },
	},
	required: ["workItemId"],
	additionalProperties: false,
};

const CREATE_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.create),
);
const UPDATE_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.updateSpecification),
);
const CANCEL_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.cancel),
);
const ACCEPT_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.accept),
);
const COMPLETE_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.complete),
);

export const HOME_SURFACE_WORK_TOOL_SPECS: HomeSurfaceToolSpec[] = [
	{
		name: "read_home_run_compact",
		description: "Retired name of read_home_run with view: compact.",
		inputSchema: READ_HOME_RUN_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readRun",
		readProjection: "run",
		retiredAliasOf: "read_home_run",
	},
	{
		name: "read_home_run_set_compact",
		description: "Retired name of read_home_run_set with view: compact.",
		inputSchema: READ_HOME_RUN_SET_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readRunSet",
		readProjection: "runSet",
		retiredAliasOf: "read_home_run_set",
	},
	{
		name: "read_child_run_tree_compact",
		description: "Retired name of read_child_run_tree with view: compact.",
		inputSchema: READ_CHILD_RUN_TREE_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readChildRunTree",
		readProjection: "tree",
		retiredAliasOf: "read_child_run_tree",
	},
	{
		name: "read_home_run_set",
		description:
			"Read Home's durable run set — plan metadata, delegated child links, progress, and active run ids — for the caller's organization.",
		inputSchema: withCompactView(READ_HOME_RUN_SET_SCHEMA),
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readRunSet",
		readProjection: "runSet",
	},
	{
		name: "read_home_run",
		description:
			"Inspect one parent Home run by runId: status, typed route, route branches, child-run links, progress, and evidence.",
		inputSchema: withCompactView(READ_HOME_RUN_SCHEMA),
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readRun",
		readProjection: "run",
	},
	{
		name: "read_home_trace",
		description:
			"Read one converged multi-tedi evidence graph for a Home run. Joins the parent Kernel trace anchor with delegated tedi event ids, tool/workstation event ids, artifacts, wake receipts, and final synthesis while leaving payloads in their canonical ledgers. Inspect gaps and complete before claiming end-to-end proof.",
		inputSchema: READ_HOME_RUN_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readRunTrace",
	},
	{
		name: "read_home_run_events",
		description:
			"Incrementally tail a Home run's durable event stream by run-local offset. Returns events[], stream.nextOffset (pass as offset on the next call to resume), and stream.closed (true when the run has reached a terminal event). Use offset=0 or omit to start from the beginning; use tail=N to read the last N events; use limit to bound one page. Pass childRunId to tail a delegated child run's events instead. Designed for terminal CLI polling: call repeatedly with the returned nextOffset until a page comes back EMPTY and stream.closed is true. stream.closed is computed from the run's terminal receipt, not from this page, so it can be true while later offsets still hold events — drain to an empty page before treating the stream as finished.",
		inputSchema: READ_HOME_RUN_EVENTS_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readRunEvents",
	},
	{
		name: "read_child_run_evidence",
		description:
			"Read delegated child-run evidence for a Home parent: child runtime events, artifacts, terminal status, preview, and stop-control state. Use this from terminal clients after read_home_run or read_home_run_set exposes delegatedTediId and childRunId.",
		inputSchema: READ_CHILD_RUN_EVIDENCE_SCHEMA,
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readChildRunEvidence",
	},
	{
		name: "read_child_run_tree",
		description:
			"Read the read-only delegated child-run hierarchy for one Home conversation. Use this to see parent Home runs, delegated tedi ids, child run ids, active nodes, and child statuses from CLI or Tedix OS without binding the caller to a child runtime.",
		inputSchema: withCompactView(READ_CHILD_RUN_TREE_SCHEMA),
		annotations: READ_ONLY,
		rpcEndpoint: "kernelRuntime/readChildRunTree",
		readProjection: "tree",
	},
	{
		name: "approve_home_plan",
		description:
			"Approve proposed Home plan assignments, promote them into Work Items, and optionally dispatch child runs.",
		inputSchema: APPROVE_HOME_PLAN_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/approvePlanAssignments",
	},
	{
		name: "respond_home_approval",
		description:
			"Approve or reject what a Home run is waiting on — write-action cards, delegation approvals, workstation attachments, and plan proposals. The target resolves from the run itself: a parked mutating-tool approval card (decision approve executes the server-stored call exactly once; reject cancels the run without executing), a Home delegation recommendation or workstation attachment work order (approve dispatches the certified work order; reject cancels it), or proposed plan assignments (approve promotes them into Work Items and dispatches; reject cancels them, optionally scoped to assignmentIds). A delegation hold routed to the org's designated approval tedi (run metadata homeDelegation.agentReview.status pending) is decided by that tedi through the Work approval plane: approve returns CONFLICT until it declines or the review expires, while reject still withdraws the delegation. Only an active org owner or admin may resolve a delegation here, and tedis never can. This is THE Home approval surface — never pass a raw approval UUID, always the runId.",
		inputSchema: RESPOND_HOME_APPROVAL_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/respondApproval",
	},
	{
		name: "cancel_home_run",
		description:
			"Stop a parent Home run and its delegated children by runId without ending the conversation. The authenticated user may stop their own run without another approval. Records a cancellation event and optional reason.",
		inputSchema: CANCEL_HOME_RUN_SCHEMA,
		annotations: DESTRUCTIVE,
		rpcEndpoint: "kernelRuntime/cancelRun",
	},
	{
		name: "steer_home_run",
		description:
			"Attach an operator steering instruction to an active parent Home run/work card without canceling the conversation. The instruction is persisted to the Home transcript and run metadata so read_home_run/read_home_messages can prove it.",
		inputSchema: STEER_HOME_RUN_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/steerRun",
	},
	{
		name: "retry_home_run",
		description:
			"Retry a failed Home routing or delegated run. When run.metadata.routeFailure.code is HOME_ROUTE_UNAVAILABLE and retryable is true, pass retryRunId as runId. Replays the saved message under current permissions; repeated calls for the same routing failure share one retry run. Poll read_home_run for its result.",
		inputSchema: zodToToolInputJsonSchema(
			RetryHomeRunInputSchema.omit({ organizationId: true }),
		),
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/retryRun",
	},
	{
		name: "retry_delegation",
		description:
			"Recover a proof-gate BLOCKED delegation Work Item: operator-gated re-dispatch, bounded by MAX_DELEGATION_RETRIES.",
		inputSchema: RETRY_DELEGATION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/retryDelegation",
	},
	{
		name: "create_work_item",
		description:
			"Create a Work Item specification. Execution is tracked separately as Attempts, and acceptance as evidence.",
		inputSchema: CREATE_WORK_ITEM_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/create",
	},
	{
		name: "update_work_item",
		description:
			"Update descriptive Work Item specification fields. Set executorReference to { type: 'external_agent', id: 'codex' } or { type: 'external_agent', id: 'claude-code' } on accepted Work to start a fresh local session with the description as its brief. Disposition, readiness, attempts, and evidence use dedicated lifecycle operations. On a version CONFLICT, re-read the Work once, reconcile your changes, and retry once with the current version. Never resend the stale request.",
		inputSchema: UPDATE_WORK_ITEM_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/updateSpecification",
	},
	{
		name: "accept_work_item",
		description:
			"Accept a proposed Work Item with an explicit acceptance contract. This does not start an attempt.",
		inputSchema: ACCEPT_WORK_ITEM_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/accept",
	},
	{
		name: "complete_work_item",
		description:
			"Complete an accepted Work Item once its Attempt has settled. Settled means done: no evidence count or review stands in front of completion.",
		inputSchema: COMPLETE_WORK_ITEM_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/complete",
	},
	{
		name: "cancel_work_item",
		description:
			"Cancel a single Work Item specification while preserving immutable attempt and evidence history.",
		inputSchema: CANCEL_WORK_ITEM_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/cancel",
	},
];
