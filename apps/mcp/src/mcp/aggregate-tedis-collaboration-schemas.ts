import { learningFeedbackContract } from "@tedix/api-contract/contracts/learning-feedback";
import { EvaluationRequestSchema } from "@tedix/api-contract/schemas/evaluation-context";
import {
	AnalyzeRecurringLearningIssuesInputSchema,
	ListLearningImprovementProposalsInputSchema,
	ListLearningInteractionsInputSchema,
	RecordLearningInteractionInputSchema,
} from "@tedix/api-contract/schemas/learning-feedback";
import type { ToolInputJsonSchema } from "@tedix/api-contract/schemas/tools";
import {
	MAX_TEDI_TURN_MINUTES,
	MIN_TEDI_TURN_MINUTES,
} from "@tedix/api-contract/schemas/tedi-turn-time-limit";
import { TurnExecutionRestrictionSchema } from "@tedix/api-contract/schemas/turn-execution-restriction";
import { procedureInputSchema } from "@tedix/api-contract/utils/procedure-schemas";
import { zodToToolInputJsonSchema } from "@tedix/api-contract/utils/tool-json-schema";

export const EMPTY_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {},
	additionalProperties: false,
};

export const RECORD_LEARNING_INTERACTION_SCHEMA = zodToToolInputJsonSchema(
	RecordLearningInteractionInputSchema.omit({ tediId: true }),
);
export const LIST_LEARNING_INTERACTIONS_SCHEMA = zodToToolInputJsonSchema(
	ListLearningInteractionsInputSchema.omit({ tediId: true }),
);
export const ATTRIBUTE_LEARNING_FEEDBACK_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(learningFeedbackContract.attributeFeedback),
);
export const RECORD_LEARNING_MEASUREMENT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(learningFeedbackContract.recordMeasurement),
);
export const GET_LEARNING_FEEDBACK_SUMMARY_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(learningFeedbackContract.getSummary),
);
export const ANALYZE_RECURRING_LEARNING_ISSUES_SCHEMA =
	zodToToolInputJsonSchema(
		AnalyzeRecurringLearningIssuesInputSchema.omit({
			tediId: true,
		}),
	);
export const PROPOSE_LEARNING_IMPROVEMENT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(learningFeedbackContract.proposeImprovement),
);
export const LIST_LEARNING_IMPROVEMENTS_SCHEMA = zodToToolInputJsonSchema(
	ListLearningImprovementProposalsInputSchema.omit({
		tediId: true,
	}),
);
export const EVALUATE_LEARNING_IMPROVEMENT_SCHEMA = zodToToolInputJsonSchema(
	procedureInputSchema(learningFeedbackContract.evaluateImprovement),
);

export const ASK_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		message: {
			type: "string",
			description: "Message to send to the tedi's main agent session.",
		},
	},
	required: ["message"],
	additionalProperties: false,
};

export const CONVERSATIONS_LIST_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		limit: { type: "integer", minimum: 1, maximum: 100 },
		search: { type: "string" },
		channel: { type: "string" },
		includeDerivedTitles: { type: "boolean" },
		includeLastMessage: { type: "boolean" },
	},
	additionalProperties: false,
};

export const SESSION_READ_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		session_key: { type: "string" },
		limit: { type: "integer", minimum: 1, maximum: 100 },
	},
	required: ["session_key"],
	additionalProperties: false,
};

const MESSAGE_ATTACHMENT_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		content: { type: "string", minLength: 1 },
		durationMs: {
			type: "number",
			minimum: 1,
			description: "Optional audio duration in milliseconds.",
		},
		fileName: { type: "string" },
		mimeType: { type: "string" },
		size: {
			type: "integer",
			minimum: 0,
			description: "Optional attachment size in bytes.",
		},
		type: { type: "string", enum: ["audio", "file", "image"] },
	},
	required: ["content", "fileName", "mimeType", "type"],
	additionalProperties: false,
};

export const MESSAGES_SEND_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		evaluation: zodToToolInputJsonSchema(EvaluationRequestSchema),
		executionRestriction: zodToToolInputJsonSchema(
			TurnExecutionRestrictionSchema,
		),
		session_key: { type: "string" },
		text: { type: "string" },
		client_request_id: { type: "string" },
		time_limit_minutes: {
			type: "integer",
			minimum: MIN_TEDI_TURN_MINUTES,
			maximum: MAX_TEDI_TURN_MINUTES,
			description:
				"For a long task you wait for: minutes the tedi may work. It is told to finish shortly before the end and closes with a report. Leave out for ordinary messages.",
		},
		attachments: {
			type: "array",
			items: MESSAGE_ATTACHMENT_SCHEMA,
			maxItems: 8,
		},
	},
	required: ["session_key"],
	additionalProperties: false,
};

export const SYNTHESIZE_SPOKEN_REPLY_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		text: {
			type: "string",
			minLength: 1,
			maxLength: 8192,
			description:
				"Assistant text to synthesize into a real spoken audio reply.",
		},
		voice: {
			type: "string",
			minLength: 1,
			maxLength: 128,
			description: "Optional provider voice name.",
		},
	},
	required: ["text"],
	additionalProperties: false,
};

export const EXECUTE_SCHEMA: ToolInputJsonSchema = {
	type: "object",
	properties: {
		code: {
			type: "string",
			description:
				"JavaScript async arrow function to run in this tedi's network-isolated JavaScript sandbox, e.g. `async () => { await state.writeFile({ path: '/out.txt', content: 'hi' }); return await state.readFile({ path: '/out.txt' }); }`. `state.*` is wired to the tedi's durable workspace; there is no network.",
		},
	},
	required: ["code"],
	additionalProperties: false,
};
