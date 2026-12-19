import {
	MACHINE_COMMAND_ENDED_EVENT,
	WORK_STATE_CHANGED_EVENT,
	WorkStateChangeSchema,
} from "@tedix/api-contract/schemas/mcp-events";
import {
	INTERACTION_REPLY_EVENT,
	interactionReplyEventDefinition,
} from "./interaction-event-definition";

/** Definitions of the Tedix-native poll events, as listed by events/list. */

export { WORK_STATE_CHANGED_EVENT };
export const WORK_ITEM_CREATED_EVENT = "work.item.created";
export const WORK_ITEM_ASSIGNED_EVENT = "work.item.assigned";
export const WORK_ITEM_CLOSED_EVENT = "work.item.closed";
export const WORK_APPROVAL_REQUESTED_EVENT = "work.approval.requested";
export const WORK_ITEM_COMMENTED_EVENT = "work.item.commented";
export const WORK_INTERACTION_REQUESTED_EVENT = "work.interaction.requested";
export const LANE_REQUESTED_EVENT = "lane.requested";
export const SKILL_RUN_FAILED_EVENT = "skill.run.failed";
export const HOME_RUN_FINISHED_EVENT = "home.run.finished";

export const NOTICE =
	"This event grants no execution authority; read current state before acting.";

export const organizationProperty = { type: "string", format: "uuid" } as const;
const idProperty = { type: "string", format: "uuid" } as const;

export function objectSchema(
	properties: Record<string, unknown>,
	required: string[],
): Record<string, unknown> {
	return { type: "object", properties, required, additionalProperties: false };
}

export const workStateChangedEventDefinition = {
	name: WORK_STATE_CHANGED_EVENT,
	description: `A Work Item changed, an Attempt settled or expired, or a registered lane went stale. ${NOTICE}`,
	delivery: ["poll"],
	inputSchema: objectSchema(
		{ organization_id: organizationProperty, work_item_id: idProperty },
		["organization_id"],
	),
	payloadSchema: objectSchema(
		{
			organization_id: organizationProperty,
			work_item_id: idProperty,
			change: {
				type: "string",
				enum: WorkStateChangeSchema.options,
			},
			disposition: {
				type: ["string", "null"],
				enum: ["accepted", "completed", "cancelled", null],
			},
			attempt_id: { type: ["string", "null"] },
			attempt_outcome: { type: ["string", "null"] },
		},
		[
			"organization_id",
			"work_item_id",
			"change",
			"disposition",
			"attempt_id",
			"attempt_outcome",
		],
	),
};

export const WORK_LIFECYCLE_EVENTS = {
	[WORK_ITEM_CREATED_EVENT]: { kind: "created", prefix: "wic1" },
	[WORK_ITEM_ASSIGNED_EVENT]: { kind: "assigned", prefix: "wia1" },
	[WORK_ITEM_CLOSED_EVENT]: { kind: "closed", prefix: "wcl1" },
} as const;
type WorkLifecycleEventName = keyof typeof WORK_LIFECYCLE_EVENTS;

export function isWorkLifecycleEvent(
	name: string,
): name is WorkLifecycleEventName {
	return Object.hasOwn(WORK_LIFECYCLE_EVENTS, name);
}

const nullableString = { type: ["string", "null"] } as const;
const workLifecyclePayloadSchema = objectSchema(
	{
		organization_id: organizationProperty,
		work_item_id: idProperty,
		actor_type: { type: "string" },
		actor_id: { type: "string" },
		disposition: {
			type: ["string", "null"],
			enum: ["completed", "cancelled", null],
		},
		executor_type: nullableString,
		executor_id: nullableString,
		previous_executor_type: nullableString,
		previous_executor_id: nullableString,
	},
	[
		"organization_id",
		"work_item_id",
		"actor_type",
		"actor_id",
		"disposition",
		"executor_type",
		"executor_id",
		"previous_executor_type",
		"previous_executor_id",
	],
);
const workItemFilter = objectSchema(
	{ organization_id: organizationProperty, work_item_id: idProperty },
	["organization_id"],
);

export const workItemCreatedEventDefinition = {
	name: WORK_ITEM_CREATED_EVENT,
	description: `A Work Item was created. Carries ids only; the title and description are never included. ${NOTICE}`,
	delivery: ["poll"],
	inputSchema: workItemFilter,
	payloadSchema: workLifecyclePayloadSchema,
};

export const workItemAssignedEventDefinition = {
	name: WORK_ITEM_ASSIGNED_EVENT,
	description: `A Work Item was created with, or moved to, an executor (a person, tedi or agent tool). Filter by executor_id to follow Work assigned to one executor. ${NOTICE}`,
	delivery: ["poll"],
	inputSchema: objectSchema(
		{
			organization_id: organizationProperty,
			work_item_id: idProperty,
			executor_id: { type: "string", minLength: 1, maxLength: 128 },
		},
		["organization_id"],
	),
	payloadSchema: workLifecyclePayloadSchema,
};

export const workItemClosedEventDefinition = {
	name: WORK_ITEM_CLOSED_EVENT,
	description: `A Work Item was closed as completed or cancelled. Summaries and reasons are never included. ${NOTICE}`,
	delivery: ["poll"],
	inputSchema: workItemFilter,
	payloadSchema: workLifecyclePayloadSchema,
};

export const workApprovalRequestedEventDefinition = {
	name: WORK_APPROVAL_REQUESTED_EVENT,
	description: `A Work approval was requested from a person or tedi. The request body is never included. ${NOTICE}`,
	delivery: ["poll"],
	inputSchema: objectSchema(
		{
			organization_id: organizationProperty,
			work_item_id: idProperty,
			approver_id: { type: "string", minLength: 1, maxLength: 128 },
		},
		["organization_id"],
	),
	payloadSchema: objectSchema(
		{
			organization_id: organizationProperty,
			work_item_id: idProperty,
			approval_id: idProperty,
			action: { type: "string" },
			authority_key: { type: "string" },
			approver_type: { type: "string", enum: ["user", "tedi"] },
			approver_id: { type: "string" },
			expires_at: { type: "string", format: "date-time" },
		},
		[
			"organization_id",
			"work_item_id",
			"approval_id",
			"action",
			"authority_key",
			"approver_type",
			"approver_id",
			"expires_at",
		],
	),
};

export const skillRunFailedEventDefinition = {
	name: SKILL_RUN_FAILED_EVENT,
	description: `A skill automation run ended failed. Carries ids and a coarse error class only. ${NOTICE}`,
	delivery: ["poll"],
	inputSchema: objectSchema(
		{
			organization_id: organizationProperty,
			tedi_id: idProperty,
			skill_id: idProperty,
		},
		["organization_id"],
	),
	payloadSchema: objectSchema(
		{
			organization_id: organizationProperty,
			run_id: { type: "string" },
			skill_id: { type: "string" },
			tedi_id: { type: "string" },
			work_item_id: { type: ["string", "null"] },
			error_class: { type: "string", enum: ["admission", "execution"] },
		},
		[
			"organization_id",
			"run_id",
			"skill_id",
			"tedi_id",
			"work_item_id",
			"error_class",
		],
	),
};

export const workItemCommentedEventDefinition = {
	name: WORK_ITEM_COMMENTED_EVENT,
	description: `A comment was added to a Work Item. The body and metadata are never included. ${NOTICE}`,
	delivery: ["poll"],
	inputSchema: objectSchema(
		{
			organization_id: organizationProperty,
			work_item_id: idProperty,
			author_type: {
				type: "string",
				enum: ["user", "tedi", "external_agent", "system"],
			},
		},
		["organization_id"],
	),
	payloadSchema: objectSchema(
		{
			organization_id: organizationProperty,
			work_item_id: idProperty,
			comment_id: idProperty,
			author_type: {
				type: "string",
				enum: ["user", "tedi", "external_agent", "system"],
			},
			author_id: { type: ["string", "null"] },
		},
		[
			"organization_id",
			"work_item_id",
			"comment_id",
			"author_type",
			"author_id",
		],
	),
};

export const workInteractionRequestedEventDefinition = {
	name: WORK_INTERACTION_REQUESTED_EVENT,
	description: `A Work Interaction was opened. The subject, prompt and metadata are never included. ${NOTICE}`,
	delivery: ["poll"],
	inputSchema: objectSchema(
		{
			organization_id: organizationProperty,
			work_item_id: idProperty,
			target_id: { type: "string", minLength: 1, maxLength: 128 },
			kind: {
				type: "string",
				enum: ["question", "input", "handoff", "coordination"],
			},
		},
		["organization_id"],
	),
	payloadSchema: objectSchema(
		{
			organization_id: organizationProperty,
			request_id: idProperty,
			work_item_id: { type: ["string", "null"] },
			project_id: { type: ["string", "null"] },
			kind: {
				type: "string",
				enum: ["question", "input", "handoff", "coordination"],
			},
			target_type: {
				type: ["string", "null"],
				enum: ["user", "tedi", "external_agent", null],
			},
			target_id: { type: ["string", "null"] },
			creator_type: {
				type: "string",
				enum: ["user", "tedi", "external_agent", "system"],
			},
			due_at: { type: ["string", "null"] },
		},
		[
			"organization_id",
			"request_id",
			"work_item_id",
			"project_id",
			"kind",
			"target_type",
			"target_id",
			"creator_type",
			"due_at",
		],
	),
};

export const pollableEventDefinitions = [
	{
		name: MACHINE_COMMAND_ENDED_EVENT,
		description: `A background command started in the authenticated person's Workspace chat ended. Requires the exact call, workspace, conversation and source turn. ${NOTICE}`,
		delivery: ["poll"],
		inputSchema: objectSchema(
			{
				organization_id: organizationProperty,
				workspace_id: idProperty,
				conversation_id: { type: "string", minLength: 1, maxLength: 128 },
				source_turn_id: { type: "string", minLength: 1, maxLength: 128 },
				call_id: idProperty,
			},
			[
				"organization_id",
				"workspace_id",
				"conversation_id",
				"source_turn_id",
				"call_id",
			],
		),
		payloadSchema: objectSchema(
			{
				organization_id: organizationProperty,
				call_id: idProperty,
				status: { type: "string", enum: ["done", "failed", "expired"] },
			},
			["organization_id", "call_id", "status"],
		),
	},
	{
		...workInteractionRequestedEventDefinition,
		name: LANE_REQUESTED_EVENT,
		inputSchema: objectSchema(
			{ organization_id: organizationProperty, work_item_id: idProperty },
			["organization_id"],
		),
		description: `Tedix requested a Codex or Claude lane from the authenticated recipient. Read the Interaction, check its requested harness and Work readiness, and obtain your own Attempt before executing. ${NOTICE}`,
	},
	{
		name: HOME_RUN_FINISHED_EVENT,
		description: `A visible Home run or delegated child completed, failed or needs input. ${NOTICE}`,
		delivery: ["poll"],
		inputSchema: objectSchema(
			{
				organization_id: organizationProperty,
				agent_session_key: { type: "string", minLength: 1, maxLength: 128 },
				conversation_id: { type: "string", minLength: 1, maxLength: 128 },
			},
			["organization_id"],
		),
		payloadSchema: objectSchema(
			{
				organization_id: organizationProperty,
				conversation_id: { type: "string" },
				run_id: { type: "string" },
				parent_run_id: { type: ["string", "null"] },
				status: {
					type: "string",
					enum: ["completed", "failed", "needs_input"],
				},
			},
			[
				"organization_id",
				"conversation_id",
				"run_id",
				"parent_run_id",
				"status",
			],
		),
	},
	interactionReplyEventDefinition,
	workStateChangedEventDefinition,
	workItemCreatedEventDefinition,
	workItemAssignedEventDefinition,
	workItemClosedEventDefinition,
	workApprovalRequestedEventDefinition,
	workItemCommentedEventDefinition,
	workInteractionRequestedEventDefinition,
	skillRunFailedEventDefinition,
];

export type PollableEventName =
	| typeof HOME_RUN_FINISHED_EVENT
	| typeof MACHINE_COMMAND_ENDED_EVENT
	| typeof INTERACTION_REPLY_EVENT
	| typeof WORK_STATE_CHANGED_EVENT
	| WorkLifecycleEventName
	| typeof WORK_APPROVAL_REQUESTED_EVENT
	| typeof WORK_ITEM_COMMENTED_EVENT
	| typeof WORK_INTERACTION_REQUESTED_EVENT
	| typeof LANE_REQUESTED_EVENT
	| typeof SKILL_RUN_FAILED_EVENT;

export function isPollableEvent(name: unknown): name is PollableEventName {
	return pollableEventDefinitions.some((event) => event.name === name);
}
