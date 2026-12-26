import { workItemsContract } from "@tedix/api-contract/contracts/work-items";
import { RetryHomeRunInputSchema } from "@tedix/api-contract/schemas/kernel-run-control";
import { HOME_RUN_EVENTS_PAGE_MAX } from "@tedix/api-contract/schemas/kernel-run-trace";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";

export const READ_HOME_RUN_SET_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		conversationId: { type: "string", default: "home:main" },
		limit: { type: "integer", minimum: 1, maximum: 100 },
	},
	additionalProperties: false,
};

export const READ_HOME_RUN_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		runId: { type: "string", minLength: 1 },
	},
	required: ["runId"],
	additionalProperties: false,
};

export const READ_HOME_RUN_EVENTS_SCHEMA: ToolInputJsonSchema = {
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
				"Long-poll budget. The read holds open for up to this many ms while the page is EMPTY and the stream is open, and returns as soon as an event lands. Code Mode allows one long poll per call. Use the returned offset in a new Code Mode call to keep waiting, or use waitMs: 0 to read available events.",
		},
	},
	required: ["runId"],
	additionalProperties: false,
};

export const READ_CHILD_RUN_EVIDENCE_SCHEMA: ToolInputJsonSchema = {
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

export const READ_CHILD_RUN_TREE_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		conversationId: { type: "string", default: "home:main" },
		limit: { type: "integer", minimum: 1, maximum: 100 },
	},
	additionalProperties: false,
};

export const APPROVE_HOME_PLAN_SCHEMA: ToolInputJsonSchema = {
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

export const RESPOND_HOME_APPROVAL_SCHEMA: ToolInputJsonSchema = {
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

export const CANCEL_HOME_RUN_SCHEMA: ToolInputJsonSchema = {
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

export const STEER_HOME_RUN_SCHEMA: ToolInputJsonSchema = {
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

export const RETRY_HOME_RUN_SCHEMA = zodToToolInputJsonSchema(
	RetryHomeRunInputSchema.omit({ organizationId: true }),
);

export const RETRY_DELEGATION_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		workItemId: { type: "string", minLength: 1 },
	},
	required: ["workItemId"],
	additionalProperties: false,
};

export const CREATE_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.create),
);
export const UPDATE_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.updateSpecification),
);
export const CANCEL_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.cancel),
);
export const ACCEPT_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.accept),
);
export const COMPLETE_WORK_ITEM_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(workItemsContract.complete),
);
