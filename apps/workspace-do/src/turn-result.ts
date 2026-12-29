/** What a chat turn hands back, and the tools its model may call. */
import type { Message, Tool, Usage } from "@earendil-works/pi-ai";
import { arr, obj, oneOf, str } from "@earendil-works/pi-schema";
import { BINDING_NAMES } from "./binding-names";
import type { WorkspaceImageAttachment } from "./attachments";
import {
	CONTINUE_AFTER_REVIEW_TOOL,
	DESCRIBE_BINDING_TOOL,
	RUN_CODE_TOOL,
	TRACK_OUTCOMES_TOOL,
} from "./prompt";
import { SMALL_MODEL_BINDINGS } from "./prompt-small-model";
import type { TurnUsage } from "./wire-events";

export const STEP_LIMIT_NOTICE =
	"This reply stopped early because it reached the step limit.";

/** A message that joins a turn already running. */
export interface AddedMessage {
	id: string;
	text: string;
	imageAttachments?: WorkspaceImageAttachment[];
}

export interface TurnProgress {
	messages: Message[];
	compaction?: TurnResult["compaction"];
}

export interface TurnResult {
	text: string;
	/** Messages appended this turn (user, assistant, tool results). */
	appended: Message[];
	usage:
		| (Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite"> & {
				partial: boolean;
		  })
		| null;
	model: string;
	stopReason: "answered" | "step_ceiling" | "aborted";
	/** A staged write that must apply before the requested work can continue. */
	waitForApprovalId?: string;
	/** New compaction summary when the loop compacted before answering. */
	compaction?: {
		summary: string;
		retainedMessages: number;
	};
}

export const TURN_TOOLS: Tool[] = [
	{
		name: RUN_CODE_TOOL,
		description:
			"Run a JavaScript module in the workspace sandbox. The module must `export default async (env) => …` and may return a JSON value. Returns the value and console output.",
		parameters: obj({
			code: str({ description: "ES module source" }),
		}),
	},
	{
		name: DESCRIBE_BINDING_TOOL,
		description: "Return the full TypeScript declaration of one env binding.",
		parameters: obj({
			name: str({
				description: BINDING_NAMES.join(" | "),
			}),
		}),
	},
	{
		name: CONTINUE_AFTER_REVIEW_TOOL,
		description:
			"End the turn and resume after this staged change applies. Use only when a remaining step the person requested depends on the saved result.",
		parameters: obj({
			approvalId: str({
				description: "The approvalId returned by the staged write.",
			}),
			reply: str({
				description: "The visible reply, including what still needs to happen.",
			}),
		}),
	},
	{
		name: TRACK_OUTCOMES_TOOL,
		description:
			"Save the checklist of tool actions for this request. Keep task names unchanged. Evidence is an exact short quote from run_code for done items, a reason for blocked or waiting items, or empty for open items.",
		parameters: obj({
			items: arr(
				obj({
					task: str({ minLength: 1, maxLength: 240 }),
					status: oneOf(["open", "done", "blocked", "waiting"]),
					evidence: str({ maxLength: 240 }),
				}),
				{ minItems: 1, maxItems: 20 },
			),
		}),
	},
];

/** What a model on the person's own computer is offered; see prompt-small-model. */
export const SMALL_MODEL_TOOLS: Tool[] = TURN_TOOLS.flatMap((tool) => {
	if (tool.name === RUN_CODE_TOOL) return [tool];
	if (tool.name !== DESCRIBE_BINDING_TOOL) return [];
	return [
		{
			...tool,
			description:
				"Shows the calls of one part of env that your instructions do not show. Not for calls they already show.",
			parameters: obj({ name: oneOf([...SMALL_MODEL_BINDINGS]) }),
		},
	];
});

export function toTurnUsage(
	usage: NonNullable<TurnResult["usage"]>,
): TurnUsage {
	return {
		inputTokens: usage.input + usage.cacheRead + usage.cacheWrite,
		outputTokens: usage.output,
		cachedInputTokens: usage.cacheRead,
		partial: usage.partial,
	};
}
