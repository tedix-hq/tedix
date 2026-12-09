/**
 * A workspace chat turn answered on the sender's own computer while the
 * organization has Tedix credits off. The workspace store names who sent the
 * turn; the API checks the switch, their membership and the machine again on
 * every call.
 */

import * as z from "zod";
import {
	MACHINE_TOOL_INPUT_SCHEMAS,
	type MachineToolCallStatus,
} from "./machines";

const RunnerChatTurnBase = {
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	/** The signed-in person who sent the turn. */
	userId: z.string().min(1),
};

export const RunnerChatTurnInputSchema = z.discriminatedUnion("op", [
	z.strictObject({
		...RunnerChatTurnBase,
		op: z.literal("queue"),
		turn: MACHINE_TOOL_INPUT_SCHEMAS.run_chat_turn,
	}),
	z.strictObject({
		...RunnerChatTurnBase,
		op: z.literal("read"),
		callId: z.uuid(),
	}),
]);
export type RunnerChatTurnInput = z.input<typeof RunnerChatTurnInputSchema>;

export type RunnerChatTurnResult =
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
			result?: string;
			error?: string;
	  }
	| { status: "refused"; message: string };

export const RUNNER_CHAT_TURN_BUSY =
	"Your computer could not be asked to answer. Try again.";
