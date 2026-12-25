import { stableStringify } from "@tedix/api-contract/utils/stable-json";
import type {
	OrganizationMachineSnapshot,
	WorkstationLeaseRefs,
} from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";

export function readConnectionLease(sql: SqlStorage, machineName: string) {
	return sql
		.exec<{ epoch: number; reporter_id: string }>(
			"SELECT epoch, reporter_id FROM machine_connection_leases WHERE machine_name = ? COLLATE NOCASE ORDER BY epoch DESC LIMIT 1",
			machineName,
		)
		.toArray()[0];
}

/** Move the connection lease; only a higher epoch takes it. */
export function writeConnectionLease(
	sql: SqlStorage,
	input: OrganizationMachineSnapshot["connectionLeases"][number],
) {
	const current = readConnectionLease(sql, input.machineName);
	if (current && current.epoch >= input.epoch)
		return current.epoch === input.epoch &&
			current.reporter_id === input.reporterId
			? "replayed"
			: "stale";
	sql.exec(
		"DELETE FROM machine_connection_leases WHERE machine_name = ? COLLATE NOCASE",
		input.machineName,
	);
	sql.exec(
		"INSERT INTO machine_connection_leases VALUES (?, ?, ?, ?)",
		input.machineName,
		input.epoch,
		input.reporterId,
		input.openedAt,
	);
	return "acquired";
}

export function acquireConnectionLease(
	sql: SqlStorage,
	lease: OrganizationMachineSnapshot["connectionLeases"][number],
) {
	return { current: writeConnectionLease(sql, lease) !== "stale" };
}

export function saveLeaseRefs(
	sql: SqlStorage,
	input: WorkstationLeaseRefs & { leaseId: string },
) {
	const payload = encodeLeaseBody(input);
	const prior = sql
		.exec<{ revision: string }>(
			"SELECT revision FROM workstation_lease_revisions WHERE lease_id = ? AND payload = ? LIMIT 1",
			input.leaseId,
			payload,
		)
		.toArray()[0];
	if (prior) return prior.revision;
	const revision = crypto.randomUUID();
	sql.exec(
		"INSERT INTO workstation_lease_revisions VALUES (?, ?, ?)",
		revision,
		input.leaseId,
		payload,
	);
	return revision;
}

export function encodeLeaseBody({
	approvalIds,
	artifactRefs,
	capabilities,
	adapters,
	metadata,
}: WorkstationLeaseRefs) {
	return stableStringify({
		approvalIds,
		artifactRefs,
		capabilities,
		adapters,
		metadata,
	});
}

export function readLeaseRefs(
	sql: SqlStorage,
	leaseId: string,
	revision: string,
): WorkstationLeaseRefs {
	const row = sql
		.exec<{ payload: string }>(
			"SELECT payload FROM workstation_lease_revisions WHERE lease_id = ? AND revision = ?",
			leaseId,
			revision,
		)
		.one();
	return JSON.parse(row.payload) as WorkstationLeaseRefs;
}
