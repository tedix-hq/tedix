/**
 * The pilot organization's machine queue and connection lease live in its own
 * store. These helpers choose between that store and the shared one, so a
 * caller reads the same way for either. Without the pilot every function falls
 * through to the shared store's queries.
 */

import type {
	OrganizationMachineCall,
	OrganizationMachineRuntime,
	OrganizationMachineSnapshot,
	OrganizationWorkstationLeasePayload,
} from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import {
	createMachineToolCall,
	MACHINE_TOOL_CALL_MAX_WAITING,
	readMachineToolCall,
	stopPendingMachineCommand,
	type CreateMachineToolCallParams,
} from "@tedix/db/queries/machines";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { MachineToolCallRow } from "@tedix/db/schema/machines";
import { createError, ErrorCodes } from "../rpc/orpc";
import { organizationInteractionPilotEnabled } from "./organization-interactions";

export function organizationMachinePilot(bindings: object, orgId: string) {
	if (!organizationInteractionPilotEnabled(bindings, orgId)) return undefined;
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

type Deps = { db: DbQueryClient; env: unknown };

export async function createQueuedMachineCall(
	deps: Deps,
	params: CreateMachineToolCallParams,
): Promise<MachineToolCallRow | null> {
	const pilot = organizationMachinePilot(deps.env as object, params.orgId);
	if (!pilot) return createMachineToolCall(deps.db, params);
	const call = await pilot.organizationMachineCallCreate({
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
	const pilot = organizationMachinePilot(deps.env as object, params.orgId);
	if (!pilot) return readMachineToolCall(deps.db, params);
	const call = await pilot.organizationMachineCallRead(params);
	return call ? pilotCallToRow(params.orgId, call) : null;
}

export async function stopQueuedMachineCommand(
	deps: Deps,
	params: { orgId: string; id: string },
): Promise<boolean> {
	const pilot = organizationMachinePilot(deps.env as object, params.orgId);
	if (!pilot) return stopPendingMachineCommand(deps.db, params);
	return pilot.organizationMachineCommandStop(params);
}

/**
 * Restore the pilot organization's machine state from an exported snapshot.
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
	const pilot = organizationMachinePilot(bindings, input.orgId);
	if (!pilot)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"This organization does not keep machine state in its own store",
		);
	if (input.snapshot.orgId !== input.orgId)
		throw createError(
			ErrorCodes.BAD_REQUEST,
			"The snapshot belongs to another organization",
		);
	const result = await pilot.organizationMachineStateRestore({
		orgId: input.orgId,
		restoreId: input.restoreId,
		authorizedBy: input.actor.id,
		snapshot: input.snapshot,
	});
	if ("refused" in result)
		throw createError(ErrorCodes.BAD_REQUEST, result.refused);
	return result;
}

/** Record a workstation lease's payload in the pilot organization's store. */
export async function recordWorkstationLeasePayload(
	bindings: object,
	orgId: string,
	lease: OrganizationWorkstationLeasePayload,
) {
	const pilot = organizationMachinePilot(bindings, orgId);
	if (!pilot) return { stored: false };
	return pilot.organizationWorkstationLeasePayloadPut({ orgId, ...lease });
}
