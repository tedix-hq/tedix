import { sessionDestination } from "@tedix/api-contract/utils/session-destinations";
import { machineToolImageData } from "@tedix/api-contract/schemas/machine-tool-calls";
import {
	MACHINE_LOCAL_CHAT_TURN_TOOL,
	MACHINE_WRITE_TOOL_NAMES,
	machineCallClaimWindowMs,
} from "@tedix/api-contract/schemas/machine-tool-names";
import {
	MACHINE_TOOL_ERROR_MAX_CHARS,
	MACHINE_TOOL_RESULT_MAX_CHARS,
} from "@tedix/api-contract/schemas/machine-constants";
import type {
	MachineCommandRecovery,
	OrganizationMachineCall,
	OrganizationMachineClaimInput,
	OrganizationMachineClaimResult,
	OrganizationMachineStoredCall,
} from "@tedix/db/queries/durable-sqlite/organization-machine-rpc";
import {
	type CallRow,
	deleteFinishedCalls,
	readCallRow,
	settleOverdue,
	toCall,
} from "./organization-machine-call-sqlite";
import { readConnectionLease } from "./organization-machine-leases";

const FILE_MUTATIONS = ["edit_file", "write_file"];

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

export function listTediCalls(
	sql: SqlStorage,
	input: { from: string; until: string },
) {
	return sql
		.exec<
			Pick<
				CallRow,
				"id" | "requested_by_id" | "status" | "created_at" | "finished_at"
			>
		>(
			`SELECT id, requested_by_id, status, created_at, finished_at
			FROM machine_tool_calls
			WHERE requested_by_type = 'tedi' AND created_at >= ? AND created_at <= ?`,
			input.from,
			input.until,
		)
		.toArray()
		.map((row) => ({
			id: row.id,
			tediId: row.requested_by_id,
			status: row.status as OrganizationMachineCall["status"],
			startedAt: row.created_at,
			finishedAt: row.finished_at,
		}));
}

/**
 * Takes back a command or a chat reply that no computer has started. A chat
 * reply also ends once a computer answers it; the computer asks and stops.
 */
export function stopPendingCommand(
	sql: SqlStorage,
	id: string,
	at: string,
	stopExpiredAt?: string,
) {
	return (
		sql
			.exec(
				`UPDATE machine_tool_calls SET status = 'done',
				result = CASE status WHEN 'claimed' THEN 'Stopped' ELSE 'Stopped before it started' END, finished_at = ?
			WHERE id = ? AND tool IN ('run_command', 'run_chat_turn', 'run_codex_chat_turn', 'run_local_chat_turn') AND (
				status = 'pending' OR (status = 'expired' AND expires_at = ?)
				OR (status = 'claimed' AND tool <> 'run_command')
			)
			RETURNING id`,
				at,
				id,
				stopExpiredAt ?? null,
			)
			.toArray().length > 0
	);
}

export function recoverCommand(
	sql: SqlStorage,
	params: MachineCommandRecovery,
) {
	if (params.at >= params.deadline || params.firstExpiry >= params.at)
		return false;
	return (
		sql
			.exec(
				`UPDATE machine_tool_calls SET status = 'pending', expires_at = ?, finished_at = NULL
		WHERE id = ? AND tool = 'run_command' AND status = 'expired'
			AND expires_at = ? AND claimed_at IS NULL AND claimed_by_reporter_id IS NULL
			AND result IS NULL AND error IS NULL
		RETURNING id`,
				params.deadline,
				params.id,
				params.firstExpiry,
			)
			.toArray().length > 0
	);
}

function storedString(
	input: string,
	key:
		| "sharedBrowserOwner"
		| "commandSession"
		| "action"
		| "tab"
		| "workspace"
		| "approvedMachineOwner"
		| "workspaceCommandRetryDevice",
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
		const lease = readConnectionLease(sql, input.machineName);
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
	const share = input.share;
	const limit = Math.min(Math.max(share ? 0 : 1, Math.trunc(input.limit)), 10);
	function belongs(row: CallRow | undefined) {
		if (!share) return true;
		if (
			!localChatOwner ||
			!row ||
			row.tool !== "browser_tab" ||
			row.requested_by_type !== "tedi" ||
			row.requested_by_id !== share.tedi ||
			storedString(row.input, "sharedBrowserOwner") !== localChatOwner ||
			storedString(row.input, "commandSession") !== share.chat
		)
			return false;
		return (
			storedString(row.input, "action") === "list" ||
			share.tabs.includes(storedString(row.input, "tab") ?? "")
		);
	}
	const answered = new Set<string>();
	const storedCalls: OrganizationMachineStoredCall[] = [];
	const outcomes = new Map(
		(input.results ?? []).map((outcome) => [outcome.callId, outcome]),
	);
	for (const outcome of outcomes.values()) {
		if (
			share &&
			(outcome.partial || !belongs(readCallRow(sql, outcome.callId)))
		)
			continue;
		if (outcome.partial) {
			if (!outcome.ok || !outcome.result) continue;
			// Accept a single recognized session address from the runner holding the
			// claim. Do not copy command logs into a pending call or settle it.
			if (
				outcome.result.length < 1024 &&
				outcome.result.startsWith('{"sessionUrl":')
			) {
				let destination;
				try {
					destination = sessionDestination(
						JSON.parse(outcome.result).sessionUrl,
					);
				} catch {}
				if (destination)
					sql.exec(
						`UPDATE machine_tool_calls SET result = ?
 WHERE id = ? AND machine_name = ? AND status = 'claimed' AND claimed_by_reporter_id = ?
 AND tool = 'run_command' AND result IS NULL AND json_extract(input,'$.background')=1
 AND (json_extract(input,'$.approvedMachineOwner') IS NULL OR json_extract(input,'$.approvedMachineOwner')=?)`,
						JSON.stringify({ sessionUrl: destination.href }),
						outcome.callId,
						machineName,
						reporterId,
						localChatOwner ?? null,
					);
			}
			if (!localChatOwner) continue;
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
		const result = outcome.result;
		const picture =
			outcome.ok &&
			result !== undefined &&
			result.length > MACHINE_TOOL_RESULT_MAX_CHARS &&
			machineToolImageData("browser_tab", result) !== undefined
				? result
				: null;
		const answer = {
			status: outcome.ok ? "done" : "failed",
			result: result?.slice(0, MACHINE_TOOL_RESULT_MAX_CHARS) ?? null,
			error: outcome.ok
				? null
				: (outcome.error || "The machine could not run the tool").slice(
						0,
						MACHINE_TOOL_ERROR_MAX_CHARS,
					),
		};
		const updated = sql.exec<CallRow>(
			`UPDATE machine_tool_calls SET status = ?, result = coalesce(CASE
				WHEN tool = 'browser_tab' AND json_extract(input, '$.action') = 'take_picture'
				THEN ? END, ?), error = ?, finished_at = ?
			WHERE id = ? AND machine_name = ? AND status = 'claimed'
				AND claimed_by_reporter_id = ?
				AND (tool <> ? OR (requested_by_type = 'user' AND requested_by_id = ?))
				AND (json_extract(input, '$.approvedMachineOwner') IS NULL OR json_extract(input, '$.approvedMachineOwner') = ?)
			RETURNING *`,
			answer.status,
			picture,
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
	if (limit === 0)
		return {
			fenced: false,
			calls: [],
			storedCalls,
			answeredCallIds: [...answered],
		};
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
		if (row.status !== "pending" || !belongs(row)) continue;
		const retryDevice = storedString(row.input, "workspaceCommandRetryDevice");
		if (retryDevice && retryDevice !== input.deviceId) continue;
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
