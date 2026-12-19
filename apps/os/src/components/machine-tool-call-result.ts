export type MachineToolCallResult = {
	status: string;
	queueWaitMs?: number;
	result?: string;
	error?: string;
};

/**
 * Reads a machine tool call again for its full result. The stored events keep
 * only the start of a result; the call itself keeps all of it. Only the one
 * who queued the call or an organization admin may read it.
 */
export async function readMachineToolCallResult(
	callId: string,
): Promise<MachineToolCallResult> {
	const { osApi } = await import("@/lib/api");
	return osApi.machines.readToolCall({ callId });
}
