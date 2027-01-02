import type {
	MachineChatFileLink,
	MachineToolCallOutcomeSchema,
} from "@tedix/api-contract/schemas/machine-tool-calls";
import type {
	BrowserAccess,
	MachineToolInput,
} from "@tedix/api-contract/schemas/machine-tool-inputs";
import type { StoredMachineToolName } from "@tedix/api-contract/schemas/machine-tool-names";
import type * as z from "zod";

export const MACHINE_CONNECTION_IDENTITY_HEADER = "X-Tedix-Machine-Connection";

export interface MachineConnectionIdentity {
	orgId: string;
	machineName: string;
	reporterId: string;
	reporterAccount?: string;
	/** The linked device the claim proved, when the Mac is linked. */
	deviceId?: string;
}

/** What the connection carries to the machine for one call. */
export interface PushedMachineToolCall {
	callId: string;
	tool: StoredMachineToolName;
	input: MachineToolInput;
	commandSession?: string;
	browserMessageAt?: number;
	browserAccess?: BrowserAccess;
	requestedBy?: { type: "user" | "tedi"; id: string };
	largePicture?: true;
	/** Where the machine reads the files of a chat reply. */
	chatFiles?: MachineChatFileLink[];
}

export type MachineToolCallOutcome = z.infer<
	typeof MachineToolCallOutcomeSchema
>;

export function encodeMachineConnectionIdentity(
	identity: MachineConnectionIdentity,
): string {
	return encodeURIComponent(JSON.stringify(identity));
}

/** Read the identity stamped by the route after it verifies the ticket. */
export function decodeMachineConnectionIdentity(
	stamped: string,
): MachineConnectionIdentity {
	return JSON.parse(decodeURIComponent(stamped)) as MachineConnectionIdentity;
}

export async function parseMachineToolCallOutcome(
	message: string,
): Promise<MachineToolCallOutcome | undefined> {
	const { MachineToolCallOutcomeSchema } =
		await import("@tedix/api-contract/schemas/machine-tool-calls");
	try {
		return MachineToolCallOutcomeSchema.parse(JSON.parse(message));
	} catch {
		return undefined;
	}
}

/** A socket may close while a claim round or answer is in flight. */
export function sendIfOpen(socket: WebSocket, message: string): boolean {
	try {
		socket.send(message);
		return true;
	} catch {
		return false;
	}
}
