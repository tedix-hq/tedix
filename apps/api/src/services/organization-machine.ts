/** An organization's machine queue and connection lease live in its own store. */

import type {
	MachineCommandRecovery,
	OrganizationMachineCall,
	OrganizationMachineRuntime,
	OrganizationMachineSnapshot,
} from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import {
	MACHINE_TOOL_CALL_MAX_WAITING,
	type CreateMachineToolCallParams,
	type ListMachineToolCallsParams,
} from "@tedix/db/queries/machines/tool-calls";
import type { MachineToolCallRow } from "@tedix/db/schema/machines";
import { createError, ErrorCodes } from "../rpc/orpc";

export function organizationMachineRuntime(bindings: object) {
	const { WORKSPACE_RUNTIME } = bindings as {
		WORKSPACE_RUNTIME?: OrganizationMachineRuntime;
	};
	if (!WORKSPACE_RUNTIME)
		throw createError(
			ErrorCodes.SERVICE_UNAVAILABLE,
			"Organization machine runtime is unavailable",
		);
	return WORKSPACE_RUNTIME;
}

export function pilotCallToRow(
	orgId: string,
	call: OrganizationMachineCall,
): MachineToolCallRow {
	return { ...call, orgId } as MachineToolCallRow;
}

type Deps = { env: unknown };

export async function createQueuedMachineCall(
	deps: Deps,
	params: CreateMachineToolCallParams,
): Promise<MachineToolCallRow | null> {
	const call = await organizationMachineRuntime(
		deps.env as object,
	).organizationMachineCallCreate({
		orgId: params.orgId,
		maxWaiting: MACHINE_TOOL_CALL_MAX_WAITING,
		at: params.at,
		call: {
			id: params.id,
			machineName: params.machineName,
			tool: params.tool,
			input: params.input,
			requestedByType: params.requestedBy.type,
			requestedById: params.requestedBy.id,
		},
	});
	return call ? pilotCallToRow(params.orgId, call) : null;
}

export async function readQueuedMachineCall(
	deps: Deps,
	params: { orgId: string; id: string },
): Promise<MachineToolCallRow | null> {
	const call = await organizationMachineRuntime(
		deps.env as object,
	).organizationMachineCallRead(params);
	return call && pilotCallToRow(params.orgId, call);
}

export async function listQueuedMachineCalls(
	deps: Deps,
	params: ListMachineToolCallsParams,
) {
	return organizationMachineRuntime(
		deps.env as object,
	).organizationMachineCallsList(params);
}

export async function stopQueuedMachineCommand(
	deps: Deps,
	params: { orgId: string; id: string; stopExpiredAt?: string },
): Promise<boolean> {
	return organizationMachineRuntime(
		deps.env as object,
	).organizationMachineCommandStop(params);
}

export async function recoverQueuedMachineCommand(
	deps: Deps,
	params: MachineCommandRecovery,
) {
	return organizationMachineRuntime(
		deps.env as object,
	).organizationMachineCommandRecover(params);
}

/**
 * Restore an organization's machine state from an exported snapshot.
 * Only an organization administrator may restore; the same restore id sent
 * again changes nothing.
 */
export async function restoreOrganizationMachineState(
	bindings: object,
	input: {
		orgId: string;
		restoreId: string;
		actor: { id: string; admin: boolean };
		snapshot: OrganizationMachineSnapshot;
	},
) {
	if (!input.actor.admin)
		throw createError(
			ErrorCodes.FORBIDDEN,
			"Only an organization administrator may restore machine state",
		);
	if (input.snapshot.orgId !== input.orgId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The snapshot belongs to another organization",
		);
	const result = await organizationMachineRuntime(
		bindings,
	).organizationMachineStateRestore({
		orgId: input.orgId,
		restoreId: input.restoreId,
		authorizedBy: input.actor.id,
		snapshot: input.snapshot,
	});
	if ("refused" in result)
		throw createError(ErrorCodes.CONFLICT, result.refused);
	return result;
}
