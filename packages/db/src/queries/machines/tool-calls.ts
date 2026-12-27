import { asc, inArray, isNull, sql } from "drizzle-orm";
import type { StoredMachineToolName } from "@tedix/api-contract/schemas/machine-tool-names";
import type { DbQueryClient } from "../../query-client";
import { machineToolCalls, workstationLeases } from "../../schema-pg/core";
import type { MachineToolCallRequesterType } from "../../schema/machines";

export async function readMachineHistoryPreflight(db: DbQueryClient) {
	const calls = await db
		.select({
			orgId: machineToolCalls.orgId,
			id: machineToolCalls.id,
			finishedAt: machineToolCalls.finishedAt,
		})
		.from(machineToolCalls)
		.limit(10_001);
	if (calls.length > 10_000)
		throw new Error("Machine history exceeds report limit");
	const [leases] = await db
		.select({
			inlineLeases: sql<number>`count(*)::int`,
			withoutOrganization: sql<number>`count(*) FILTER (WHERE ${workstationLeases.orgId} IS NULL)::int`,
		})
		.from(workstationLeases)
		.where(isNull(workstationLeases.payloadRevision));
	return { calls, leases };
}

export async function listSharedMachineToolCallIds(db: DbQueryClient) {
	const rows = await db
		.select({ id: machineToolCalls.id })
		.from(machineToolCalls)
		.orderBy(asc(machineToolCalls.id))
		.limit(10_001);
	if (rows.length > 10_000)
		throw new Error("Machine history exceeds report limit");
	return rows.map((row) => row.id);
}

/** Whole rows by ID, for the backup taken before the table goes. */
export function listSharedMachineToolCalls(db: DbQueryClient, ids: string[]) {
	return (
		db
			.select()
			.from(machineToolCalls)
			// bound-params: Postgres only; the one caller passes pages of 200
			.where(inArray(machineToolCalls.id, ids))
			.orderBy(asc(machineToolCalls.id))
	);
}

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
