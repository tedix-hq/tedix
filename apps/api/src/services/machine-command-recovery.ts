import { MACHINE_TOOL_CALL_CLAIM_WINDOW_MS } from "@tedix/api-contract/schemas/machine-constants";
import type { MachineToolCallRow } from "@tedix/db/schema/machines";
import { readStoredMachineToolInput } from "./machine-claim-round";

/** Exact standalone reads; a workspace policy pattern alone does not prove replay safety. */
export function isRecoverableCommand(input: Record<string, unknown>): boolean {
	return (
		input.background === true &&
		input.folder === undefined &&
		input.workspace === undefined &&
		(input.command === "uptime" ||
			input.command === "date" ||
			input.command === "tedix --version")
	);
}

/** Only the first, verifiably never-claimed expiry can be recovered. */
export function commandRecoveryWindow(
	row: MachineToolCallRow,
	now = Date.now(),
) {
	if (
		row.tool !== "run_command" ||
		row.status !== "expired" ||
		!row.finishedAt ||
		row.claimedAt !== null ||
		row.claimedByReporterId !== null ||
		row.result !== null ||
		row.error !== null
	)
		return null;
	const firstExpiry =
		Date.parse(row.createdAt) + MACHINE_TOOL_CALL_CLAIM_WINDOW_MS;
	const deadline = firstExpiry + 2 * MACHINE_TOOL_CALL_CLAIM_WINDOW_MS;
	if (
		Date.parse(row.expiresAt) !== firstExpiry ||
		now < firstExpiry ||
		now >= deadline
	)
		return null;
	const stored = readStoredMachineToolInput(row.input);
	if (
		!stored.workspaceCommandOrigin ||
		!stored.workspaceCommandRetryDevice ||
		!isRecoverableCommand(stored.input)
	)
		return null;
	return {
		firstExpiry,
		deadline,
		deviceId: stored.workspaceCommandRetryDevice,
	};
}
