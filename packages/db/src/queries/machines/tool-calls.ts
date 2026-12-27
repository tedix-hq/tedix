import type { StoredMachineToolName } from "@tedix/api-contract/schemas/machine-tool-names";
import type { MachineToolCallRequesterType } from "../../schema/machines";

/** How many calls may wait for one machine before new ones are refused. */
export const MACHINE_TOOL_CALL_MAX_WAITING = 20;

export interface CreateMachineToolCallParams {
	id: string;
	orgId: string;
	machineName: string;
	tool: StoredMachineToolName;
	/** The tool's checked input as JSON text. */
	input: string;
	requestedBy: { type: MachineToolCallRequesterType; id: string };
	at?: string;
}

/** Calls of one organization made in `[from, until)`, after the cursor when given. */
export interface ListMachineToolCallsParams {
	orgId: string;
	from: string;
	until: string;
	machineName?: string;
	/** Only the tools that change a workspace or run a command. */
	writesOnly: boolean;
	order: "oldest" | "newest";
	after?: { createdAt: string; id: string };
	limit: number;
}
