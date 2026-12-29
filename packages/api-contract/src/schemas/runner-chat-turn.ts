import * as z from "zod";
import { MACHINE_TOOL_INPUT_SCHEMAS } from "./machine-tool-inputs";
import { MACHINE_CHAT_FILES_MAX } from "./machine-constants";
import {
	type MachineToolCallStatus,
	RunnerChatFileSchema,
} from "./machine-tool-calls";

const LOCAL_MODEL_PREFIX = "local-machine/";
export function localChatModelId(
	machine: string,
	server: string,
	model: string,
) {
	return `${LOCAL_MODEL_PREFIX}${encodeURIComponent(machine.toLowerCase())}/${server}/${model}`;
}
export function isLocalChatModelId(id: string | undefined) {
	return id?.startsWith(LOCAL_MODEL_PREFIX) === true;
}

/** Claude Code on the sender's own computer, signed in to their own plan. */
export const OWN_CLAUDE_MODEL_ID = "claude-code";
/** The coding agents that answer a chat on the sender's own plan, by model id. */
export const OWN_PLAN_MODELS = {
	[OWN_CLAUDE_MODEL_ID]: { agent: "Claude Code", plan: "Claude" },
	codex: { agent: "Codex", plan: "ChatGPT" },
} as const;
export type OwnPlanModelId = keyof typeof OWN_PLAN_MODELS;
export function isOwnPlanModelId(id: string | undefined): id is OwnPlanModelId {
	return id !== undefined && Object.hasOwn(OWN_PLAN_MODELS, id);
}
/** A choice that answers on the sender's own computer and uses no Tedix credits. */
export function isOwnComputerModelId(id: string | undefined) {
	return isOwnPlanModelId(id) || isLocalChatModelId(id);
}

const RunnerChatTurnBase = {
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	/** The signed-in person who sent the turn. */
	userId: z.string().min(1),
};

export const RunnerChatTurnInputSchema = z.discriminatedUnion("op", [
	z.strictObject({ ...RunnerChatTurnBase, op: z.literal("list") }),
	z.strictObject({
		...RunnerChatTurnBase,
		op: z.literal("queue"),
		modelId: z.string().max(1300).optional(),
		turn: MACHINE_TOOL_INPUT_SCHEMAS.run_chat_turn,
		/** Pictures and scans of the chat that the sender's plan can look at. */
		files: z.array(RunnerChatFileSchema).max(MACHINE_CHAT_FILES_MAX).optional(),
	}),
	z.strictObject({
		...RunnerChatTurnBase,
		op: z.literal("read"),
		callId: z.uuid(),
	}),
	z.strictObject({
		...RunnerChatTurnBase,
		op: z.literal("stop"),
		callId: z.uuid(),
	}),
]);
export type RunnerChatTurnInput = z.input<typeof RunnerChatTurnInputSchema>;

export type RunnerChatModelChoice = { id: string; label: string };

export type RunnerChatTurnResult =
	| { status: "models"; models: RunnerChatModelChoice[] }
	| {
			status: "queued";
			callId: string;
			/** The computer that will answer. */
			machine: string;
			/** Whether it is online now; an offline one answers when it reconnects. */
			online: boolean;
	  }
	| {
			status: "call";
			callStatus: MachineToolCallStatus;
			/** While the computer is answering: whether it holds its connection to Tedix. */
			connected?: boolean;
			result?: string;
			error?: string;
	  }
	| {
			status: "refused";
			message: string;
			/** Optional across API/Worker releases; never sent to chat clients. */ code?: string;
	  };

export const RUNNER_CHAT_TURN_BUSY =
	"Your computer could not be asked to answer. Try again.";
