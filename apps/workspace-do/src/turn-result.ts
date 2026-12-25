/** What a chat turn hands back, and the tools its model may call. */
import type { Message, Tool, Usage } from "@earendil-works/pi-ai";
import { obj, str } from "@earendil-works/pi-schema";
import type { WorkspaceImageAttachment } from "./attachments";
import {
	CONTINUE_AFTER_REVIEW_TOOL,
	DESCRIBE_BINDING_TOOL,
	RUN_CODE_TOOL,
} from "./prompt";
import type { TurnUsage } from "./wire-events";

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
	steps: number;
	usage:
		| (Pick<Usage, "input" | "output" | "cacheRead" | "cacheWrite"> & {
				partial: boolean;
		  })
		| null;
	model: string;
	stopReason: "answered" | "step_ceiling" | "aborted";
	/**
	 * Writes that came back "Approval required". The turn does not stop at
	 * them: the person decides on the card while the agent goes on.
	 */
	approvalsRequested: number;
	/** Messages sent while the turn worked that the model read. */
	addedMessages: number;
	/** A staged write that must apply before the requested work can continue. */
	waitForApprovalId?: string;
	/** New compaction summary when the loop compacted before answering. */
	compaction?: {
		summary: string;
		droppedMessages: number;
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
				description:
					"outputs | documents | sheets | presentations | apps | resources | accounts | work | views | web | machine | memory",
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
];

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
