/**
 * What the workspace store sends when its agent uses a machine for the person
 * who sent a chat turn. The store only names who is acting; the API checks
 * their membership, their workspace access and every machine rule again when
 * the call is made.
 */

import * as z from "zod";
import {
	type MachineCommandEndedEventSchema,
	WorkspaceCommandOriginSchema,
} from "./mcp-events";
import { type Machine } from "./machines";
import {
	type MachineToolCall,
	type MachineToolCallStatus,
	RequestMachineToolCallInputSchema,
} from "./machine-tool-calls";
import { MACHINE_TOOL_INPUT_SCHEMAS } from "./machine-tool-inputs";

export const MACHINE_REQUEST_BUSY =
	"The machine request could not be completed. Try again.";
export const MACHINE_COMMAND_NOT_FOUND =
	"Machine command not found for this conversation.";
export const MACHINE_RETRY_PRIVATE_WORKSPACE =
	"To retry after reconnecting, ask again in a private workspace that only you can open.";
export const MACHINE_COMMAND_RECOVERY_INELIGIBLE =
	"This machine command is no longer eligible for recovery.";

const WorkspaceMachineRequestBase = {
	/** Set only by the workspace host for person-sent turns without computer access. */
	browserConversation: z.string().min(1).max(500).optional(),
	organizationId: z.string().min(1),
	workspaceId: z.string().min(1),
	/** The signed-in person who sent the turn. */
	userId: z.string().min(1),
	/** The tedi the person addressed as the turn's guest, when there is one. */
	tediId: z.string().min(1).optional(),
};

export const WorkspaceMachineInputSchema = z.discriminatedUnion("op", [
	z.strictObject({ ...WorkspaceMachineRequestBase, op: z.literal("list") }),
	z.strictObject({
		...WorkspaceMachineRequestBase,
		op: z.literal("call"),
		conversationId: z.string().min(1).optional(),
		sourceTurnId: WorkspaceCommandOriginSchema.shape.sourceTurnId.optional(),
		/** When the person sent the chat message, stamped by the workspace host. */
		browserMessageAt: z.number().int().positive().optional(),
		/** An automation the person set up in this chat, stamped by the workspace host. */
		browserAutomation: z.literal(true).optional(),
		retryOnReconnect: z.literal(true).optional(),
		/** Start a scoped discovery at the named location, without chat cwd state. */
		discovery: z.literal(true).optional(),
		privateRead: z.literal(true).optional(),
		/**
		 * The chat asked nobody because `grantCovers` said a grant covers this
		 * terminal. The call is refused when that is no longer so.
		 */
		underGrant: z.literal(true).optional(),
		call: RequestMachineToolCallInputSchema,
	}),
	/** Whether the tedi may open this terminal without a card. Runs nothing. */
	z.strictObject({
		...WorkspaceMachineRequestBase,
		op: z.literal("grantCovers"),
		call: RequestMachineToolCallInputSchema,
	}),
	z.strictObject({
		...WorkspaceMachineRequestBase,
		...WorkspaceCommandOriginSchema.shape,
		op: z.literal("pollCommandEnded"),
		callId: z.uuid(),
		allowRecovery: z.literal(true).optional(),
	}),
	z.strictObject({
		...WorkspaceMachineRequestBase,
		...WorkspaceCommandOriginSchema.shape,
		op: z.literal("readCheckout"),
		callId: z.uuid(),
	}),
	z.strictObject({
		...WorkspaceMachineRequestBase,
		op: z.literal("read"),
		callId: z.uuid(),
		conversationId: z.string().min(1).optional(),
		privateRead: z.literal(true).optional(),
	}),
]);

export type WorkspaceCommandRule = {
	id: string;
	machine: string;
	input: z.infer<typeof MACHINE_TOOL_INPUT_SCHEMAS.run_command>;
};

export type WorkspaceMachineInput = z.input<typeof WorkspaceMachineInputSchema>;

export type WorkspaceMachineResult =
	| {
			status: "machines";
			/** `ownedBySender`: the sender's own runner reports from it. */
			machines: Array<Machine & { ownedBySender?: boolean }>;
	  }
	| { status: "queued"; callId: string; callStatus: MachineToolCallStatus }
	| { status: "grant"; covered: boolean }
	| { status: "call"; call: MachineToolCall }
	| {
			status: "commandEvent";
			// The Workspace host starts its subscription at submission. A terminal
			// event and its authorized canonical result come from the same row.
			terminal: {
				event: z.infer<typeof MachineCommandEndedEventSchema>;
				call: MachineToolCall;
			} | null;
	  }
	| { status: "refused"; message: string };
