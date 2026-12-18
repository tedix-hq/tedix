import type {
	OrganizationMachineRestoreResult,
	OrganizationMachineSnapshot,
	WorkstationLeaseRefs,
} from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import {
	type CallRow,
	readCallRow,
	toCall,
} from "./organization-machine-call-sqlite";
import {
	encodeLeaseBody,
	putLeasePayload,
	writeConnectionLease,
} from "./organization-machine-leases";

export function exportState(
	sql: SqlStorage,
	orgId: string,
): OrganizationMachineSnapshot {
	return {
		orgId,
		leasePayloadRevisions: sql
			.exec<{ lease_id: string; revision: string; payload: string }>(
				"SELECT lease_id, revision, payload FROM workstation_lease_revisions ORDER BY lease_id, revision",
			)
			.toArray()
			.map((row) => ({
				leaseId: row.lease_id,
				revision: row.revision,
				...(JSON.parse(row.payload) as WorkstationLeaseRefs),
			})),
		calls: sql
			.exec<CallRow>("SELECT * FROM machine_tool_calls ORDER BY created_at, id")
			.toArray()
			.map(toCall),
		leasePayloads: sql
			.exec<{
				lease_id: string;
				work_item_id: string | null;
				attempt_id: string | null;
				status: string;
				payload: string;
				updated_at: string;
			}>("SELECT * FROM workstation_lease_payloads ORDER BY lease_id")
			.toArray()
			.map((row) => ({
				leaseId: row.lease_id,
				workItemId: row.work_item_id,
				attemptId: row.attempt_id,
				status: row.status,
				payload: row.payload,
				updatedAt: row.updated_at,
			})),
		connectionLeases: sql
			.exec<{
				machine_name: string;
				epoch: number;
				reporter_id: string;
				opened_at: number;
			}>("SELECT * FROM machine_connection_leases ORDER BY machine_name")
			.toArray()
			.map((row) => ({
				machineName: row.machine_name,
				epoch: row.epoch,
				reporterId: row.reporter_id,
				openedAt: row.opened_at,
			})),
	};
}

const CALL_PROGRESS: Record<string, number> = {
	pending: 0,
	claimed: 1,
	done: 2,
	failed: 2,
	expired: 2,
};

/**
 * Fill what this store lacks from an exported snapshot. A call that is
 * further along here is kept; a finished call here never reopens. A repeated
 * restore id returns the first result and changes nothing.
 */
export function restoreState(
	sql: SqlStorage,
	input: {
		orgId: string;
		restoreId: string;
		authorizedBy: string;
		snapshot: OrganizationMachineSnapshot;
	},
): OrganizationMachineRestoreResult {
	const prior = sql
		.exec<{ result: string }>(
			"SELECT result FROM machine_state_restores WHERE restore_id = ?",
			input.restoreId,
		)
		.toArray()[0];
	if (prior)
		return {
			...(JSON.parse(prior.result) as OrganizationMachineRestoreResult),
			replayed: true,
		};
	let calls = 0;
	for (const call of input.snapshot.calls) {
		const existing = readCallRow(sql, call.id);
		if (!existing) {
			sql.exec(
				`INSERT INTO machine_tool_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
				call.id,
				call.machineName,
				call.tool,
				call.input,
				call.requestedByType,
				call.requestedById,
				call.status,
				call.result,
				call.error,
				call.claimedByReporterId,
				call.createdAt,
				call.claimedAt,
				call.finishedAt,
				call.expiresAt,
			);
			calls++;
			continue;
		}
		if (
			(CALL_PROGRESS[call.status] ?? 0) <= (CALL_PROGRESS[existing.status] ?? 0)
		)
			continue;
		sql.exec(
			`UPDATE machine_tool_calls SET status = ?, result = ?, error = ?,
				claimed_by_reporter_id = ?, claimed_at = ?, finished_at = ? WHERE id = ?`,
			call.status,
			call.result,
			call.error,
			call.claimedByReporterId,
			call.claimedAt,
			call.finishedAt,
			call.id,
		);
		calls++;
	}
	let leasePayloads = 0;
	for (const body of input.snapshot.leasePayloadRevisions ?? []) {
		const { leaseId, revision } = body;
		const payload = encodeLeaseBody(body);
		const inserted = sql
			.exec(
				"INSERT INTO workstation_lease_revisions VALUES (?, ?, ?) ON CONFLICT(revision) DO NOTHING RETURNING revision",
				revision,
				leaseId,
				payload,
			)
			.toArray().length;
		// Both sides use the canonical encoding the store writes, so an
		// unchanged revision matches whatever order its keys arrive in.
		const stored = inserted
			? undefined
			: sql
					.exec<{ lease_id: string; payload: string }>(
						"SELECT lease_id, payload FROM workstation_lease_revisions WHERE revision = ?",
						revision,
					)
					.toArray()[0];
		if (
			stored &&
			(stored.lease_id !== leaseId ||
				encodeLeaseBody(JSON.parse(stored.payload) as WorkstationLeaseRefs) !==
					payload)
		)
			throw new Error(
				"Workstation lease payload revision conflicts with the snapshot",
			);
		leasePayloads += inserted;
	}
	for (const lease of input.snapshot.leasePayloads)
		if (putLeasePayload(sql, lease)) leasePayloads++;
	let connectionLeases = 0;
	for (const lease of input.snapshot.connectionLeases)
		if (writeConnectionLease(sql, lease) === "acquired") connectionLeases++;
	const result = { calls, leasePayloads, connectionLeases, replayed: false };
	sql.exec(
		"INSERT INTO machine_state_restores VALUES (?, ?, ?)",
		input.restoreId,
		input.authorizedBy,
		JSON.stringify(result),
	);
	return result;
}
