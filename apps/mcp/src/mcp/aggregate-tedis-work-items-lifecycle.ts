import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";
import {
	MUTATING,
	READ_ONLY,
	type TediToolSpec,
} from "./aggregate-tedis-shared";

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
const WORK_ITEM_RELATION_SCHEMA: ToolInputJsonSchema = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.addRelation),
);

export const WORK_ITEM_LIFECYCLE_TOOLS: TediToolSpec[] = [
	{
		name: "list_work_cases",
		remoteName: "list_work_cases",
		description:
			"List Work groups (epics) in the destination project before mapping source lists. Filter to open stages.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(workItemsContract.listCases),
		),
		annotations: READ_ONLY,
		rpcEndpoint: "workItems/listCases",
		includeTediIdParam: false,
	},
	{
		name: "import_tasks",
		remoteName: "import_tasks",
		description:
			"Save reviewed task mappings as Work groups, Priority, and exported comment history. Name each task's human owner. Imported comments preserve source attribution and do not send notices.",
		inputSchema: zodToToolInputJsonSchema(
			procedureInputSchema(workItemsContract.importTasks),
		),
		annotations: MUTATING,
		rpcEndpoint: "workItems/importTasks",
		includeTediIdParam: false,
		credentialDerivedTediActor: true,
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
		// The comment input is strict; the API derives the author from the caller.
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
			"Read comments on one Work Item, starting with the newest by default or the oldest with order oldest. Pass commentsNextCursor with the same order to continue.",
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
			"Relate two Work Items as blockers, supersedes, duplicates, or references.",
		inputSchema: WORK_ITEM_RELATION_SCHEMA,
		annotations: MUTATING,
		rpcEndpoint: "workItems/addRelation",
	},
];
