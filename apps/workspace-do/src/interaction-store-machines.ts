import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type { OrganizationMachineRuntime } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import {
	claimRound,
	createCall,
	listCalls,
	listTediCalls,
	readCall,
	recoverCommand,
	stopPendingCommand,
} from "./organization-machine-calls";
import {
	acquireConnectionLease,
	putLeasePayload,
	readLeaseRefs,
	saveLeaseRefs,
} from "./organization-machine-leases";
import { moveSharedMachineCalls } from "./organization-machine-history";
import { exportState, restoreState } from "./organization-machine-state";
import type { InteractionStorePilotHost } from "./organization-interaction-store";

/**
 * Bring in the calls Postgres still holds before answering from history. A
 * failed move is logged and tried again by the next call.
 */
async function withHistory(host: InteractionStorePilotHost, orgId: string) {
	try {
		await moveSharedMachineCalls(host, orgId);
	} catch (error) {
		console.warn(
			JSON.stringify({
				event: "organization_machine_calls_move_failed",
				organizationId: orgId,
				error: error instanceof Error ? error.name : "unknown",
			}),
		);
	}
}

/** Run one machine-state step serialized. */
export function withPilotTransaction<T>(
	host: InteractionStorePilotHost,
	orgId: string,
	operation: (sql: SqlStorage) => T,
): Promise<T> {
	const sql = host.store(orgId);
	return host.serialized(async () =>
		host.transactionSync(() => operation(sql)),
	);
}

export function pilotMachineCallCreate(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCallCreate"]
	>[0],
) {
	return withPilotTransaction(host, input.orgId, (sql) =>
		createCall(sql, {
			call: input.call,
			maxWaiting: input.maxWaiting,
			at: input.at ?? new Date().toISOString(),
		}),
	);
}

export async function pilotMachineCallRead(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCallRead"]
	>[0],
) {
	await withHistory(host, input.orgId);
	return withPilotTransaction(host, input.orgId, (sql) =>
		readCall(sql, input.id, input.at ?? new Date().toISOString()),
	);
}

export async function pilotMachineCallsList(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCallsList"]
	>[0],
) {
	await withHistory(host, input.orgId);
	return withPilotTransaction(host, input.orgId, (sql) =>
		listCalls(sql, input),
	);
}

export function pilotMachineTediCalls(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineTediCalls"]
	>[0],
) {
	return withPilotTransaction(host, input.orgId, (sql) =>
		listTediCalls(sql, input),
	);
}

export function pilotMachineCommandStop(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCommandStop"]
	>[0],
) {
	return withPilotTransaction(host, input.orgId, (sql) =>
		stopPendingCommand(
			sql,
			input.id,
			input.at ?? new Date().toISOString(),
			input.stopExpiredAt,
		),
	);
}

export function pilotMachineCommandRecover(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCommandRecover"]
	>[0],
) {
	return withPilotTransaction(host, input.orgId, (sql) =>
		recoverCommand(sql, input),
	);
}

export async function pilotMachineClaim(
	host: InteractionStorePilotHost,
	input: Parameters<OrganizationMachineRuntime["organizationMachineClaim"]>[0],
) {
	await withHistory(host, input.orgId);
	return withPilotTransaction(host, input.orgId, (sql) =>
		claimRound(sql, { ...input, at: input.at ?? new Date().toISOString() }),
	);
}

export function pilotMachineLeaseAcquire(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineLeaseAcquire"]
	>[0],
) {
	return withPilotTransaction(host, input.orgId, (sql) =>
		acquireConnectionLease(sql, input),
	);
}

export function saveWorkstationLeaseRefs(
	host: InteractionStorePilotHost,
	input: Parameters<OrganizationMachineRuntime["saveWorkstationLeaseRefs"]>[0],
) {
	return withPilotTransaction(host, input.orgId, (sql) =>
		saveLeaseRefs(sql, input),
	);
}

export function readWorkstationLeaseRefs(
	host: InteractionStorePilotHost,
	input: Parameters<OrganizationMachineRuntime["readWorkstationLeaseRefs"]>[0],
) {
	return withPilotTransaction(host, input.orgId, (sql) =>
		readLeaseRefs(sql, input.leaseId, input.revision),
	);
}

export async function pilotWorkstationLeaseSync(
	host: InteractionStorePilotHost,
	input: { orgId: string; leaseId: string },
) {
	const sql = host.store(input.orgId);
	const { readWorkstationLeasePayload } =
		await import("@tedix/db/queries/workstation-lease-payload");
	await host.serialized(() =>
		host.withShared(async (db) => {
			const lease = await readWorkstationLeasePayload(db, input);
			if (!lease) return;
			const refs = lease.payloadRevision
				? readLeaseRefs(sql, lease.leaseId, lease.payloadRevision)
				: undefined;
			putLeasePayload(sql, {
				...lease,
				payload: stableStringify({
					...lease.payload,
					...refs,
					metadata: { ...refs?.metadata, ...lease.payload.metadata },
				}),
			});
		}),
	);
}

export function pilotMachineStateExport(
	host: InteractionStorePilotHost,
	input: { orgId: string },
) {
	return withPilotTransaction(host, input.orgId, (sql) =>
		exportState(sql, input.orgId),
	);
}

export function pilotMachineStateRestore(
	host: InteractionStorePilotHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineStateRestore"]
	>[0],
) {
	return withPilotTransaction(host, input.orgId, (sql) => {
		// A refusal is returned, so it never breaks the object's input gate.
		if (!input.authorizedBy)
			return { refused: "A restore needs the person who authorized it" };
		if (input.snapshot.orgId !== input.orgId)
			return { refused: "The snapshot belongs to another organization" };
		return restoreState(sql, input);
	});
}
