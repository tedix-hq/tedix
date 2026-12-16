import {
	MACHINE_CHAT_TURN_ANSWER_WINDOW_MS,
	MACHINE_COMMAND_ANSWER_WINDOW_MS,
	MACHINE_FILE_ANSWER_WINDOW_MS,
	MACHINE_FINISHED_CALL_RETENTION_MS,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
	MACHINE_STORAGE_CLEAN_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_TIMEOUT_ERROR,
	MACHINE_TOOL_ERROR_MAX_CHARS,
	MACHINE_TOOL_RESULT_MAX_CHARS,
	MACHINE_WRITE_TOOL_NAMES,
	machineCallClaimWindowMs,
} from "@tedix/api-contract/schemas/machines";
import type {
	OrganizationMachineCall,
	OrganizationMachineClaimInput,
	OrganizationMachineClaimResult,
	OrganizationMachineRestoreResult,
	OrganizationMachineSnapshot,
	OrganizationMachineStoredCall,
	OrganizationWorkstationLeasePayload,
	WorkstationLeaseRefs,
} from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import { stableStringify } from "@tedix/api-contract/utils/stable-json";

export const MACHINE_STATE_SCHEMA = `
CREATE TABLE IF NOT EXISTS machine_tool_calls (
	id TEXT PRIMARY KEY NOT NULL,
	machine_name TEXT NOT NULL,
	tool TEXT NOT NULL,
	input TEXT NOT NULL,
	requested_by_type TEXT NOT NULL,
	requested_by_id TEXT NOT NULL,
	status TEXT NOT NULL,
	result TEXT,
	error TEXT,
	claimed_by_reporter_id TEXT,
	created_at TEXT NOT NULL,
	claimed_at TEXT,
	finished_at TEXT,
	expires_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS machine_tool_calls_by_machine
	ON machine_tool_calls (machine_name, status, created_at, id);
CREATE INDEX IF NOT EXISTS machine_tool_calls_by_finished
	ON machine_tool_calls (finished_at) WHERE finished_at IS NOT NULL;
CREATE TABLE IF NOT EXISTS machine_connection_leases (
	machine_name TEXT PRIMARY KEY NOT NULL,
	epoch INTEGER NOT NULL,
	reporter_id TEXT NOT NULL,
	opened_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS workstation_lease_payloads (
	lease_id TEXT PRIMARY KEY NOT NULL,
	work_item_id TEXT,
	attempt_id TEXT,
	status TEXT NOT NULL,
	payload TEXT NOT NULL,
	updated_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS machine_state_restores (
	restore_id TEXT PRIMARY KEY NOT NULL,
	authorized_by TEXT NOT NULL,
	result TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS machine_connection_epoch_by_name ON machine_connection_leases(machine_name COLLATE NOCASE, epoch DESC);
CREATE TABLE IF NOT EXISTS workstation_lease_revisions (
	revision TEXT PRIMARY KEY NOT NULL,
	lease_id TEXT NOT NULL,
	payload TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS workstation_revisions_by_lease ON workstation_lease_revisions(lease_id);`;

type CallRow = {
	id: string;
	machine_name: string;
	tool: string;
	input: string;
	requested_by_type: string;
	requested_by_id: string;
	status: string;
	result: string | null;
	error: string | null;
	claimed_by_reporter_id: string | null;
	created_at: string;
	claimed_at: string | null;
	finished_at: string | null;
	expires_at: string;
};

const FILE_MUTATIONS = ["edit_file", "write_file"];

function toCall(row: CallRow): OrganizationMachineCall {
	return {
		id: row.id,
		machineName: row.machine_name,
		tool: row.tool as OrganizationMachineCall["tool"],
		input: row.input,
		requestedByType:
			row.requested_by_type as OrganizationMachineCall["requestedByType"],
		requestedById: row.requested_by_id,
		status: row.status as OrganizationMachineCall["status"],
		result: row.result,
		error: row.error,
		claimedByReporterId: row.claimed_by_reporter_id,
		createdAt: row.created_at,
		claimedAt: row.claimed_at,
		finishedAt: row.finished_at,
		expiresAt: row.expires_at,
	};
}

function readCallRow(sql: SqlStorage, id: string) {
	return sql
		.exec<CallRow>("SELECT * FROM machine_tool_calls WHERE id = ?", id)
		.toArray()[0];
}

/** Queue one call unless too many already wait for the machine. */
export function createCall(
	sql: SqlStorage,
	input: {
		call: Pick<
			OrganizationMachineCall,
			| "id"
			| "machineName"
			| "tool"
			| "input"
			| "requestedByType"
			| "requestedById"
		>;
		maxWaiting: number;
		at: string;
	},
): OrganizationMachineCall | null {
	const { call, at } = input;
	const waiting = sql
		.exec<{ n: number }>(
			`SELECT count(*) AS n FROM machine_tool_calls
			WHERE machine_name = ? AND status = 'pending' AND expires_at > ?`,
			call.machineName,
			at,
		)
		.one().n;
	if (waiting >= input.maxWaiting) return null;
	const expiresAt = new Date(
		Date.parse(at) + machineCallClaimWindowMs(call.tool),
	).toISOString();
	// A repeated id keeps the first call: a retried request queues nothing twice.
	sql.exec(
		`INSERT OR IGNORE INTO machine_tool_calls
			(id, machine_name, tool, input, requested_by_type, requested_by_id,
			 status, created_at, expires_at)
		VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
		call.id,
		call.machineName,
		call.tool,
		call.input,
		call.requestedByType,
		call.requestedById,
		at,
		expiresAt,
	);
	return toCall(readCallRow(sql, call.id)!);
}

/** Settle calls whose time ran out, for one call or one machine. */
export function settleOverdue(
	sql: SqlStorage,
	at: string,
	scope: { id: string } | { machineName: string },
) {
	const answerDeadline = new Date(
		Date.parse(at) - MACHINE_TOOL_CALL_ANSWER_WINDOW_MS,
	).toISOString();
	const commandDeadline = new Date(
		Date.parse(at) - MACHINE_COMMAND_ANSWER_WINDOW_MS,
	).toISOString();
	const fileDeadline = new Date(
		Date.parse(at) - MACHINE_FILE_ANSWER_WINDOW_MS,
	).toISOString();
	const storageDeadline = new Date(
		Date.parse(at) - MACHINE_STORAGE_CLEAN_ANSWER_WINDOW_MS,
	).toISOString();
	const chatTurnDeadline = new Date(
		Date.parse(at) - MACHINE_CHAT_TURN_ANSWER_WINDOW_MS,
	).toISOString();
	const where = "id" in scope ? "id = ?" : "machine_name = ?";
	const key = "id" in scope ? scope.id : scope.machineName;
	sql.exec(
		`UPDATE machine_tool_calls SET
			status = CASE WHEN status = 'pending' THEN 'expired' ELSE 'failed' END,
			error = CASE WHEN status = 'pending' THEN error ELSE ? END,
			finished_at = ?
		WHERE ${where} AND (
			(status = 'pending' AND expires_at <= ?)
			OR (status = 'claimed' AND claimed_at <= CASE
				WHEN tool = 'run_command' THEN ?
				WHEN tool = 'clean_storage' THEN ?
				WHEN tool IN ('read_file', 'read_image') THEN ?
				WHEN tool IN ('run_chat_turn', 'run_local_chat_turn') THEN ?
				ELSE ? END))`,
		MACHINE_TOOL_CALL_TIMEOUT_ERROR,
		at,
		key,
		at,
		commandDeadline,
		storageDeadline,
		fileDeadline,
		chatTurnDeadline,
		answerDeadline,
	);
}

/** Delete finished calls older than the retention window; open calls stay. */
export function deleteFinishedCalls(sql: SqlStorage, at: string) {
	sql.exec(
		`DELETE FROM machine_tool_calls
		WHERE status IN ('done', 'failed', 'expired') AND finished_at < ?`,
		new Date(Date.parse(at) - MACHINE_FINISHED_CALL_RETENTION_MS).toISOString(),
	);
}

export function readCall(sql: SqlStorage, id: string, at: string) {
	settleOverdue(sql, at, { id });
	const row = readCallRow(sql, id);
	return row ? toCall(row) : null;
}

export function listCalls(
	sql: SqlStorage,
	input: {
		from: string;
		until: string;
		machineName?: string;
		writesOnly: boolean;
		order: "oldest" | "newest";
		after?: { createdAt: string; id: string };
		limit: number;
	},
) {
	const newest = input.order === "newest";
	const where = ["created_at >= ?", "created_at < ?"];
	const args: (string | number)[] = [input.from, input.until];
	if (input.machineName !== undefined) {
		where.push("machine_name = ?");
		args.push(input.machineName);
	}
	if (input.writesOnly) {
		where.push(
			`tool IN (${MACHINE_WRITE_TOOL_NAMES.map(() => "?").join(", ")})`,
		);
		args.push(...MACHINE_WRITE_TOOL_NAMES);
	}
	if (input.after) {
		const op = newest ? "<" : ">";
		where.push(`(created_at ${op} ? OR (created_at = ? AND id ${op} ?))`);
		args.push(input.after.createdAt, input.after.createdAt, input.after.id);
	}
	const dir = newest ? "DESC" : "ASC";
	return sql
		.exec<CallRow & { result_chars: number | null }>(
			`SELECT *, length(result) AS result_chars FROM machine_tool_calls
			WHERE ${where.join(" AND ")}
			ORDER BY created_at ${dir}, id ${dir} LIMIT ?`,
			...args,
			input.limit,
		)
		.toArray()
		.map(({ result_chars, ...row }) => {
			const { result: _result, expiresAt: _expires, ...call } = toCall(row);
			return { ...call, resultChars: result_chars };
		});
}

export function stopPendingCommand(sql: SqlStorage, id: string, at: string) {
	return (
		sql
			.exec(
				`UPDATE machine_tool_calls SET status = 'done',
				result = 'Stopped before it started', finished_at = ?
			WHERE id = ? AND tool = 'run_command' AND status = 'pending'
			RETURNING id`,
				at,
				id,
			)
			.toArray().length > 0
	);
}

/** Move the connection lease; only a higher epoch takes it. */
function writeConnectionLease(
	sql: SqlStorage,
	input: {
		machineName: string;
		epoch: number;
		reporterId: string;
		openedAt: number;
	},
) {
	const current = sql
		.exec<{ epoch: number; reporter_id: string }>(
			"SELECT epoch, reporter_id FROM machine_connection_leases WHERE machine_name = ? COLLATE NOCASE ORDER BY epoch DESC LIMIT 1",
			input.machineName,
		)
		.toArray()[0];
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

function storedString(
	input: string,
	key: "workspace" | "approvedMachineOwner",
): string | null {
	try {
		const value = (JSON.parse(input) as Record<string, unknown>)[key];
		return typeof value === "string" ? value : null;
	} catch {
		return null;
	}
}

/**
 * One round: check the lease epoch, store the answers of calls this reporter
 * claimed, settle overdue calls, then claim the oldest waiting ones. All of it
 * runs in one serialized step, so a round from a superseded connection can
 * neither claim nor store.
 */
export function claimRound(
	sql: SqlStorage,
	input: OrganizationMachineClaimInput & { at: string },
): OrganizationMachineClaimResult {
	if (input.epoch !== undefined) {
		const lease = sql
			.exec<{ epoch: number; reporter_id: string }>(
				"SELECT epoch, reporter_id FROM machine_connection_leases WHERE machine_name = ? COLLATE NOCASE ORDER BY epoch DESC LIMIT 1",
				input.machineName,
			)
			.toArray()[0];
		if (
			!lease ||
			lease.epoch !== input.epoch ||
			lease.reporter_id !== input.reporterId
		)
			return { fenced: true };
	}
	const { at, machineName, reporterId } = input;
	const localChatOwner = input.reporterAccount?.startsWith("user:")
		? input.reporterAccount.slice("user:".length)
		: undefined;
	const limit = Math.min(Math.max(1, Math.trunc(input.limit)), 10);
	const answered = new Set<string>();
	const storedCalls: OrganizationMachineStoredCall[] = [];
	const outcomes = new Map(
		(input.results ?? []).map((outcome) => [outcome.callId, outcome]),
	);
	for (const outcome of outcomes.values()) {
		if (outcome.partial) {
			if (!outcome.ok || !outcome.result || !localChatOwner) continue;
			const text = outcome.result.slice(0, MACHINE_TOOL_RESULT_MAX_CHARS);
			sql.exec(
				`UPDATE machine_tool_calls SET result = ?
				WHERE id = ? AND machine_name = ? AND status = 'claimed'
					AND claimed_by_reporter_id = ? AND tool = ?
					AND requested_by_type = 'user' AND requested_by_id = ?
					AND (result IS NULL OR length(result) < length(?))`,
				text,
				outcome.callId,
				machineName,
				reporterId,
				MACHINE_LOCAL_CHAT_TURN_TOOL,
				localChatOwner,
				text,
			);
			continue;
		}
		const answer = {
			status: outcome.ok ? "done" : "failed",
			result:
				outcome.result === undefined
					? null
					: outcome.result.slice(0, MACHINE_TOOL_RESULT_MAX_CHARS),
			error: outcome.ok
				? null
				: (outcome.error || "The machine could not run the tool").slice(
						0,
						MACHINE_TOOL_ERROR_MAX_CHARS,
					),
		};
		const updated = sql.exec<CallRow>(
			`UPDATE machine_tool_calls SET status = ?, result = ?, error = ?, finished_at = ?
			WHERE id = ? AND machine_name = ? AND status = 'claimed'
				AND claimed_by_reporter_id = ?
				AND (tool <> ? OR (requested_by_type = 'user' AND requested_by_id = ?))
				AND (json_extract(input, '$.approvedMachineOwner') IS NULL OR json_extract(input, '$.approvedMachineOwner') = ?)
			RETURNING *`,
			answer.status,
			answer.result,
			answer.error,
			at,
			outcome.callId,
			machineName,
			reporterId,
			MACHINE_LOCAL_CHAT_TURN_TOOL,
			localChatOwner ?? null,
			localChatOwner ?? null,
		);
		const stored = updated.toArray()[0];
		if (stored) {
			answered.add(stored.id);
			storedCalls.push({
				id: stored.id,
				machineName: stored.machine_name,
				tool: stored.tool as OrganizationMachineStoredCall["tool"],
				requestedByType:
					stored.requested_by_type as OrganizationMachineStoredCall["requestedByType"],
				requestedById: stored.requested_by_id,
				status: stored.status as "done" | "failed",
				result: stored.result,
				error: stored.error,
			});
			continue;
		}
		// A resend of the exact answer this reporter already stored is still
		// answered. A call settled some other way, such as a timeout, holds a
		// different answer, so the machine keeps its own to send again.
		const existing = readCallRow(sql, outcome.callId);
		if (
			existing &&
			existing.machine_name === machineName &&
			existing.claimed_by_reporter_id === reporterId &&
			(storedString(existing.input, "approvedMachineOwner") ??
				localChatOwner) === localChatOwner &&
			(existing.tool !== MACHINE_LOCAL_CHAT_TURN_TOOL ||
				(existing.requested_by_type === "user" &&
					existing.requested_by_id === localChatOwner)) &&
			existing.status === answer.status &&
			existing.result === answer.result &&
			existing.error === answer.error
		)
			answered.add(existing.id);
	}
	settleOverdue(sql, at, { machineName });
	deleteFinishedCalls(sql, at);
	const open = sql
		.exec<CallRow>(
			`SELECT * FROM machine_tool_calls
			WHERE machine_name = ? AND (status = 'claimed'
				OR (status = 'pending' AND expires_at > ?))
			ORDER BY created_at, id`,
			machineName,
			at,
		)
		.toArray();
	// One file mutation per workspace may be in flight; a missing workspace
	// never matches another call.
	const busy = new Set<string>();
	for (const row of open)
		if (row.status === "claimed" && FILE_MUTATIONS.includes(row.tool)) {
			const workspace = storedString(row.input, "workspace");
			if (workspace !== null) busy.add(workspace);
		}
	const picked: CallRow[] = [];
	for (const row of open) {
		if (row.status !== "pending") continue;
		const approvedOwner = storedString(row.input, "approvedMachineOwner");
		if (approvedOwner && approvedOwner !== localChatOwner) continue;
		if (
			row.tool === MACHINE_LOCAL_CHAT_TURN_TOOL &&
			(row.requested_by_type !== "user" ||
				row.requested_by_id !== localChatOwner)
		)
			continue;
		if (FILE_MUTATIONS.includes(row.tool)) {
			const workspace = storedString(row.input, "workspace");
			if (workspace !== null) {
				const blocked = busy.has(workspace);
				busy.add(workspace);
				if (blocked) continue;
			}
		}
		if (picked.length < limit) picked.push(row);
	}
	const calls = picked.map((row) =>
		toCall(
			sql
				.exec<CallRow>(
					`UPDATE machine_tool_calls SET status = 'claimed',
						claimed_by_reporter_id = ?, claimed_at = ?
					WHERE id = ? RETURNING *`,
					reporterId,
					at,
					row.id,
				)
				.one(),
		),
	);
	return { fenced: false, calls, storedCalls, answeredCallIds: [...answered] };
}

export function putLeasePayload(
	sql: SqlStorage,
	lease: OrganizationWorkstationLeasePayload,
) {
	const written = sql.exec(
		`INSERT INTO workstation_lease_payloads VALUES (?, ?, ?, ?, ?, ?)
		ON CONFLICT (lease_id) DO UPDATE SET
			status = excluded.status, payload = excluded.payload,
			updated_at = excluded.updated_at
		WHERE excluded.updated_at >= workstation_lease_payloads.updated_at
		RETURNING lease_id`,
		lease.leaseId,
		lease.workItemId,
		lease.attemptId,
		lease.status,
		lease.payload,
		lease.updatedAt,
	);
	return written.toArray().length > 0;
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

function encodeLeaseBody({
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
