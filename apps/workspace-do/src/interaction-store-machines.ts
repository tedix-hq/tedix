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
	readLeaseRefs,
	saveLeaseRefs,
} from "./organization-machine-leases";
import { exportState, restoreState } from "./organization-machine-state";
import type { InteractionStoreHost } from "./organization-interaction-store";

/** Run one machine-state step serialized. */
export function withStoreTransaction<T>(
	host: InteractionStoreHost,
	orgId: string,
	operation: (sql: SqlStorage) => T,
): Promise<T> {
	const sql = host.store(orgId);
	return host.serialized(async () =>
		host.transactionSync(() => operation(sql)),
	);
}

export function machineCallCreate(
	host: InteractionStoreHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCallCreate"]
	>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		createCall(sql, {
			call: input.call,
			maxWaiting: input.maxWaiting,
			at: input.at ?? new Date().toISOString(),
		}),
	);
}

export function machineCallRead(
	host: InteractionStoreHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCallRead"]
	>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		readCall(sql, input.id, input.at ?? new Date().toISOString()),
	);
}

export function machineCallsList(
	host: InteractionStoreHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCallsList"]
	>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		listCalls(sql, input),
	);
}

export function machineTediCalls(
	host: InteractionStoreHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineTediCalls"]
	>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		listTediCalls(sql, input),
	);
}

export function machineCommandStop(
	host: InteractionStoreHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCommandStop"]
	>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		stopPendingCommand(
			sql,
			input.id,
			input.at ?? new Date().toISOString(),
			input.stopExpiredAt,
		),
	);
}

export function machineCommandRecover(
	host: InteractionStoreHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineCommandRecover"]
	>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		recoverCommand(sql, input),
	);
}

export function machineClaim(
	host: InteractionStoreHost,
	input: Parameters<OrganizationMachineRuntime["organizationMachineClaim"]>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		claimRound(sql, { ...input, at: input.at ?? new Date().toISOString() }),
	);
}

export function machineLeaseAcquire(
	host: InteractionStoreHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineLeaseAcquire"]
	>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		acquireConnectionLease(sql, input),
	);
}

export function saveWorkstationLeaseRefs(
	host: InteractionStoreHost,
	input: Parameters<OrganizationMachineRuntime["saveWorkstationLeaseRefs"]>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		saveLeaseRefs(sql, input),
	);
}

export function readWorkstationLeaseRefs(
	host: InteractionStoreHost,
	input: Parameters<OrganizationMachineRuntime["readWorkstationLeaseRefs"]>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		readLeaseRefs(sql, input.leaseId, input.revision),
	);
}

export function machineStateExport(
	host: InteractionStoreHost,
	input: { orgId: string },
) {
	return withStoreTransaction(host, input.orgId, (sql) =>
		exportState(sql, input.orgId),
	);
}

export function machineStateRestore(
	host: InteractionStoreHost,
	input: Parameters<
		OrganizationMachineRuntime["organizationMachineStateRestore"]
	>[0],
) {
	return withStoreTransaction(host, input.orgId, (sql) => {
		// A refusal is returned, so it never breaks the object's input gate.
		if (!input.authorizedBy)
			return { refused: "A restore needs the person who authorized it" };
		if (input.snapshot.orgId !== input.orgId)
			return { refused: "The snapshot belongs to another organization" };
		return restoreState(sql, input);
	});
}
