/**
 * The pilot organization's machine queue and connection lease live in its own
 * store. These helpers choose between that store and the shared one, so a
 * caller can still read calls queued before the organization switched stores.
 */

import { usesOrganizationStore } from "@tedix/db/queries/durable-sqlite/organization-interaction-rpc";
import type {
	MachineCommandRecovery,
	OrganizationMachineCall,
	OrganizationMachineRuntime,
	OrganizationMachineSnapshot,
} from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import {
	createMachineToolCall,
	listMachineToolCallsInRange,
	MACHINE_TOOL_CALL_MAX_WAITING,
	readMachineToolCall,
	recoverMachineCommand,
	stopPendingMachineCommand,
	type CreateMachineToolCallParams,
} from "@tedix/db/queries/machines/tool-calls";
import type { DbQueryClient } from "@tedix/db/query-client";
import type { MachineToolCallRow } from "@tedix/db/schema/machines";
import { createError, ErrorCodes } from "../rpc/orpc";

export function organizationMachinePilot(bindings: object, orgId: string) {
	return usesOrganizationStore(bindings, orgId)
		? organizationMachineRuntime(bindings)
		: undefined;
}

/**
 * The store itself, whatever the setting says. An organization that was
 * switched off can still read what only its own store holds.
 */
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
	if (pilot) {
		const call = await pilot.organizationMachineCallRead(params);
		return call
			? pilotCallToRow(params.orgId, call)
			: readMachineToolCall(deps.db, params);
	}
	const shared = await readMachineToolCall(deps.db, params);
	if (shared || !(deps.env as { WORKSPACE_RUNTIME?: object }).WORKSPACE_RUNTIME)
		return shared;
	const store = organizationMachineRuntime(deps.env as object);
	const call = await store.organizationMachineCallRead(params);
	return call ? pilotCallToRow(params.orgId, call) : null;
}

export async function listQueuedMachineCalls(
	deps: Deps,
	params: Parameters<typeof listMachineToolCallsInRange>[1],
) {
	const pilot = organizationMachinePilot(deps.env as object, params.orgId);
	if (!pilot) return listMachineToolCallsInRange(deps.db, params);
	const [shared, local] = await Promise.all([
		listMachineToolCallsInRange(deps.db, params),
		pilot.organizationMachineCallsList(params),
	]);
	const byId = new Map([...shared, ...local].map((row) => [row.id, row]));
	const direction = params.order === "oldest" ? 1 : -1;
	return [...byId.values()]
		.sort(
			(a, b) =>
				direction *
				(a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id)),
		)
		.slice(0, params.limit);
}

export async function stopQueuedMachineCommand(
	deps: Deps,
	params: { orgId: string; id: string; stopExpiredAt?: string },
): Promise<boolean> {
	const pilot = organizationMachinePilot(deps.env as object, params.orgId);
	if (!pilot) return stopPendingMachineCommand(deps.db, params);
	return pilot.organizationMachineCommandStop(params);
}

export async function recoverQueuedMachineCommand(
	deps: Deps,
	params: MachineCommandRecovery,
) {
	const pilot = organizationMachinePilot(deps.env as object, params.orgId);
	if (!pilot) return recoverMachineCommand(deps.db, params);
	return pilot.organizationMachineCommandRecover(params);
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
			ErrorCodes.PRECONDITION_FAILED,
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
		throw createError(ErrorCodes.CONFLICT, result.refused);
	return result;
}
