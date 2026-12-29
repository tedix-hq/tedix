import {
	MACHINE_CHAT_TURN_ANSWER_WINDOW_MS,
	MACHINE_COMMAND_ANSWER_WINDOW_MS,
	MACHINE_FILE_ANSWER_WINDOW_MS,
	MACHINE_FINISHED_CALL_RETENTION_MS,
	MACHINE_STORAGE_CLEAN_ANSWER_WINDOW_MS,
	MACHINE_TERMINAL_WRITE_UNKNOWN_ERROR,
	MACHINE_TOOL_CALL_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_TIMEOUT_ERROR,
} from "@tedix/api-contract/schemas/machine-constants";
import type { OrganizationMachineCall } from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";

export type CallRow = {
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

export function toCall(row: CallRow): OrganizationMachineCall {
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

export function readCallRow(sql: SqlStorage, id: string) {
	return sql
		.exec<CallRow>("SELECT * FROM machine_tool_calls WHERE id = ?", id)
		.toArray()[0];
}

/** Add one whole call; a call this store already has stays as it is. */
export function insertCall(sql: SqlStorage, call: OrganizationMachineCall) {
	sql.exec(
		`INSERT OR IGNORE INTO machine_tool_calls VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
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
			error = CASE WHEN status = 'pending' THEN error WHEN tool = 'terminal_write' THEN ? ELSE ? END,
			finished_at = ?
		WHERE ${where} AND (
			(status = 'pending' AND expires_at <= ?)
			OR (status = 'claimed' AND claimed_at <= CASE
				WHEN tool = 'run_command' THEN ?
				WHEN tool = 'clean_storage' THEN ?
				WHEN tool IN ('read_file', 'read_image') THEN ?
				WHEN tool IN ('run_chat_turn', 'run_codex_chat_turn', 'run_local_chat_turn', 'run_review') THEN ?
				ELSE ? END))`,
		MACHINE_TERMINAL_WRITE_UNKNOWN_ERROR,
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
