import {
	DESTRUCTIVE,
	MUTATING,
	READ_ONLY,
	withCompactView,
	type HomeSurfaceToolSpec,
} from "./home-surface-tool-spec";
import {
	ACCEPT_WORK_ITEM_SCHEMA,
	APPROVE_HOME_PLAN_SCHEMA,
	CANCEL_HOME_RUN_SCHEMA,
	CANCEL_WORK_ITEM_SCHEMA,
	COMPLETE_WORK_ITEM_SCHEMA,
	CREATE_WORK_ITEM_SCHEMA,
	READ_CHILD_RUN_EVIDENCE_SCHEMA,
	READ_CHILD_RUN_TREE_SCHEMA,
	READ_HOME_RUN_EVENTS_SCHEMA,
	READ_HOME_RUN_SCHEMA,
	READ_HOME_RUN_SET_SCHEMA,
	RESPOND_HOME_APPROVAL_SCHEMA,
	RETRY_DELEGATION_SCHEMA,
	RETRY_HOME_RUN_SCHEMA,
	STEER_HOME_RUN_SCHEMA,
	UPDATE_WORK_ITEM_SCHEMA,
} from "./home-surface-work-tool-schemas";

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
			"List Home runs for a conversation in the current organization. The run set includes plan metadata, delegated child links, progress and active run IDs.",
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
		inputSchema: RETRY_HOME_RUN_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "kernelRuntime/retryRun",
	},
	{
		name: "retry_delegation",
		description:
			"Restart an accepted Work Item after its delegated run failed, expired, or was stopped. Requires operator access and confirmation that the old child stopped. Retries are limited.",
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
