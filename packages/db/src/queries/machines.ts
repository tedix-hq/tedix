/**
 * Machines and the queue of tool calls for them. A machine is known
 * by the name its runners send with their health reports; a call is queued for
 * that name, claimed by a runner on the machine and answered once.
 */

import {
	and,
	asc,
	desc,
	eq,
	exists,
	gt,
	gte,
	inArray,
	isNotNull,
	isNull,
	lt,
	lte,
	not,
	notInArray,
	or,
	sql,
	type SQL,
	type SQLWrapper,
} from "drizzle-orm";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import { coreStore, jsonRead } from "../core-store/dialect";
import {
	MACHINE_CHAT_TURN_ANSWER_WINDOW_MS,
	MACHINE_COMMAND_ANSWER_WINDOW_MS,
	MACHINE_FILE_ANSWER_WINDOW_MS,
	MACHINE_LOCAL_CHAT_TURN_TOOL,
	MACHINE_ONLINE_WINDOW_MS,
	MACHINE_STORED_TOOL_NAMES,
	MACHINE_TOOL_CALL_ANSWER_WINDOW_MS,
	MACHINE_TOOL_CALL_STATUS_VALUES,
	MACHINE_TOOL_CALL_TIMEOUT_ERROR,
	MACHINE_TOOL_ERROR_MAX_CHARS,
	MACHINE_TOOL_RESULT_MAX_CHARS,
	MACHINE_WRITE_TOOL_NAMES,
	machineCallClaimWindowMs,
	type StoredMachineToolName,
} from "@tedix/api-contract/schemas/machines";
import { coreTable } from "../core-store/client";
import type { DbQueryClient } from "../query-client";
import { dispatcherHealthReports as schemaDispatcherHealthReports } from "../schema/dispatcher-health";
import {
	machineToolCalls as schemaMachineToolCalls,
	machineToolPolls as schemaMachineToolPolls,
	type MachineToolCallRequesterType,
	type MachineToolCallRow,
} from "../schema/machines";

export interface ListMachinesResult {
	machineName: string;
	executors: string[];
	lastSeenAt: string;
	cliVersion: string | null;
	machineTools: StoredMachineToolName[];
	online: boolean;
}

const KNOWN_TOOLS = new Set<string>(MACHINE_STORED_TOOL_NAMES);

/**
 * Machines of exactly one organization, grouped by the name their runners
 * report. The newest report of a machine decides the tools it accepts.
 */
export async function listMachines(
	db: DbQueryClient,
	params: { orgId: string; at?: string },
): Promise<ListMachinesResult[]> {
	const dispatcherHealthReports = coreTable(db, schemaDispatcherHealthReports);
	const machineToolPolls = coreTable(db, schemaMachineToolPolls);
	const now = Date.parse(params.at ?? new Date().toISOString());
	const [rows, polls] = await db.batch([
		db
			.select({
				machineName: dispatcherHealthReports.machineName,
				executor: dispatcherHealthReports.executor,
				reportedAt: dispatcherHealthReports.reportedAt,
				cliVersion: dispatcherHealthReports.cliVersion,
				machineTools: dispatcherHealthReports.machineTools,
			})
			.from(dispatcherHealthReports)
			.where(
				and(
					eq(dispatcherHealthReports.orgId, params.orgId),
					isNotNull(dispatcherHealthReports.machineName),
				),
			)
			.orderBy(asc(dispatcherHealthReports.reportedAt)),
		db
			.select({
				machineName: machineToolPolls.machineName,
				lastPolledAt: machineToolPolls.lastPolledAt,
			})
			.from(machineToolPolls)
			.where(eq(machineToolPolls.orgId, params.orgId)),
	]);
	const machines = new Map<string, ListMachinesResult & { key: string }>();
	for (const row of rows) {
		if (!row.machineName) continue;
		const key = row.machineName.toLowerCase();
		const machine = machines.get(key) ?? {
			key,
			machineName: row.machineName,
			executors: [],
			lastSeenAt: row.reportedAt,
			cliVersion: null,
			machineTools: [],
			online: false,
		};
		// Rows arrive oldest first, so the newest report wins.
		machine.machineName = row.machineName;
		machine.lastSeenAt = row.reportedAt;
		machine.cliVersion = row.cliVersion ?? machine.cliVersion;
		if (Array.isArray(row.machineTools))
			machine.machineTools = [
				...new Set(row.machineTools.filter((tool) => KNOWN_TOOLS.has(tool))),
			] as StoredMachineToolName[];
		// The supervisor's own heartbeat row is not an agent the machine runs.
		if (
			row.executor !== "supervisor" &&
			!machine.executors.includes(row.executor)
		)
			machine.executors.push(row.executor);
		machines.set(key, machine);
	}
	for (const poll of polls) {
		const machine = machines.get(poll.machineName);
		if (machine && poll.lastPolledAt > machine.lastSeenAt)
			machine.lastSeenAt = poll.lastPolledAt;
	}
	return [...machines.values()]
		.map(({ key: _key, ...machine }) => ({
			...machine,
			executors: machine.executors.sort(),
			online: now - Date.parse(machine.lastSeenAt) <= MACHINE_ONLINE_WINDOW_MS,
		}))
		.sort((a, b) => a.machineName.localeCompare(b.machineName));
}

/**
 * Whose computer each machine is, by its lowercase name: the account its
 * runners sign in with, such as `user:<id>`. Null when no report names an
 * account or when reports for that name come from more than one account.
 */
export async function listMachineOwners(
	db: DbQueryClient,
	params: { orgId: string },
): Promise<Map<string, string | null>> {
	const dispatcherHealthReports = coreTable(db, schemaDispatcherHealthReports);
	const rows = await db
		.selectDistinct({
			machineName: dispatcherHealthReports.machineName,
			reportedBy: dispatcherHealthReports.reportedBy,
		})
		.from(dispatcherHealthReports)
		.where(
			and(
				eq(dispatcherHealthReports.orgId, params.orgId),
				isNotNull(dispatcherHealthReports.machineName),
			),
		);
	const owners = new Map<string, string | null>();
	for (const row of rows) {
		if (!row.machineName) continue;
		const key = row.machineName.toLowerCase();
		const account = row.reportedBy ?? null;
		owners.set(
			key,
			owners.has(key) && owners.get(key) !== account ? null : account,
		);
	}
	return owners;
}

/**
 * True when `reportedBy` sent a health report for this machine under this
 * reporter id. Only then may the caller claim the machine's tool calls.
 */
export async function isMachineReporter(
	db: DbQueryClient,
	params: {
		orgId: string;
		reporterId: string;
		machineName: string;
		reportedBy: string;
	},
): Promise<boolean> {
	const dispatcherHealthReports = coreTable(db, schemaDispatcherHealthReports);
	const rows = await db
		.select({ reporterId: dispatcherHealthReports.reporterId })
		.from(dispatcherHealthReports)
		.where(
			and(
				eq(dispatcherHealthReports.orgId, params.orgId),
				eq(dispatcherHealthReports.reporterId, params.reporterId),
				eq(dispatcherHealthReports.machineName, params.machineName),
				eq(dispatcherHealthReports.reportedBy, params.reportedBy),
			),
		)
		.limit(1);
	return rows.length > 0;
}

/** How many calls may wait for one machine before new ones are refused. */
export const MACHINE_TOOL_CALL_MAX_WAITING = 20;

export interface CreateMachineToolCallParams {
	id: string;
	orgId: string;
	machineName: string;
	tool: StoredMachineToolName;
	/** The tool's checked input as JSON text. */
	input: string;
	requestedBy: { type: MachineToolCallRequesterType; id: string };
	at?: string;
}

/**
 * Queue one call. Returns null when too many calls already wait for the
 * machine; the check and the insert are one statement.
 */
export async function createMachineToolCall(
	db: DbQueryClient,
	params: CreateMachineToolCallParams,
): Promise<MachineToolCallRow | null> {
	const machineToolCalls = coreTable(db, schemaMachineToolCalls);
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
	const at = params.at ?? new Date().toISOString();
	const expiresAt = new Date(
		Date.parse(at) + machineCallClaimWindowMs(params.tool),
	).toISOString();
	const waiting = alias(machineToolCalls, "waiting");
	const [row] = await db
		.insert(machineToolCalls)
		.select(
			db
				.select({
					id: sql<string>`${params.id}`.as("id"),
					orgId: sql<string>`${params.orgId}`.as("org_id"),
					machineName: sql<string>`${params.machineName}`.as("machine_name"),
					tool: sql<StoredMachineToolName>`${params.tool}`.as("tool"),
					input: sql<string>`${params.input}`.as("input"),
					requestedByType:
						sql<MachineToolCallRequesterType>`${params.requestedBy.type}`.as(
							"requested_by_type",
						),
					requestedById: sql<string>`${params.requestedBy.id}`.as(
						"requested_by_id",
					),
					status: sql<"pending">`'pending'`.as("status"),
					result: sql<null>`NULL`.as("result"),
					error: sql<null>`NULL`.as("error"),
					claimedByReporterId: sql<null>`NULL`.as("claimed_by_reporter_id"),
					createdAt: sql<string>`${at}`.as("created_at"),
					claimedAt: sql<null>`NULL`.as("claimed_at"),
					finishedAt: sql<null>`NULL`.as("finished_at"),
					expiresAt: sql<string>`${expiresAt}`.as("expires_at"),
				})
				.from(sql`(SELECT 1) AS one`)
				.where(
					sql`${db
						.select({ n: sql`count(*)` })
						.from(waiting)
						.where(
							and(
								eq(waiting.orgId, params.orgId),
								eq(waiting.machineName, params.machineName),
								eq(waiting.status, "pending"),
								gt(waiting.expiresAt, at),
							),
						)} < ${MACHINE_TOOL_CALL_MAX_WAITING}`,
				),
		)
		.onConflictDoNothing({ target: machineToolCalls.id })
		.returning();
	return row ?? null;
}

/**
 * Settle calls whose time ran out: a waiting call nobody claimed expires, and
 * a claimed call without an answer fails. `scope` narrows it to one call or
 * one machine; the organization always bounds it.
 */
function buildSettleOverdueStatement(
	db: DbQueryClient,
	params: {
		orgId: string;
		at: string;
		scope: { id: string } | { machineName: string };
		connectionFence?: SQL;
	},
) {
	const machineToolCalls = coreTable(db, schemaMachineToolCalls);
	const answerDeadline = new Date(
		Date.parse(params.at) - MACHINE_TOOL_CALL_ANSWER_WINDOW_MS,
	).toISOString();
	// A command may run for its whole timeout before it counts as unanswered.
	const commandDeadline = new Date(
		Date.parse(params.at) - MACHINE_COMMAND_ANSWER_WINDOW_MS,
	).toISOString();
	const fileDeadline = new Date(
		Date.parse(params.at) - MACHINE_FILE_ANSWER_WINDOW_MS,
	).toISOString();
	const chatTurnDeadline = new Date(
		Date.parse(params.at) - MACHINE_CHAT_TURN_ANSWER_WINDOW_MS,
	).toISOString();
	const unclaimed = sql`${machineToolCalls.status} = 'pending' AND ${machineToolCalls.expiresAt} <= ${params.at}`;
	const unanswered = sql`${machineToolCalls.status} = 'claimed' AND ${machineToolCalls.claimedAt} <= CASE WHEN ${machineToolCalls.tool} = 'run_command' THEN ${commandDeadline} WHEN ${machineToolCalls.tool} IN ('read_file', 'read_image') THEN ${fileDeadline} WHEN ${machineToolCalls.tool} IN ('run_chat_turn', 'run_local_chat_turn') THEN ${chatTurnDeadline} ELSE ${answerDeadline} END`;
	return db
		.update(machineToolCalls)
		.set({
			status: sql`CASE WHEN ${machineToolCalls.status} = 'pending' THEN 'expired' ELSE 'failed' END`,
			error: sql`CASE WHEN ${machineToolCalls.status} = 'pending' THEN ${machineToolCalls.error} ELSE ${MACHINE_TOOL_CALL_TIMEOUT_ERROR} END`,
			finishedAt: params.at,
		})
		.where(
			and(
				eq(machineToolCalls.orgId, params.orgId),
				params.connectionFence,
				"id" in params.scope
					? eq(machineToolCalls.id, params.scope.id)
					: eq(machineToolCalls.machineName, params.scope.machineName),
				or(sql`(${unclaimed})`, sql`(${unanswered})`),
			),
		);
}

/** One call of exactly one organization, with an overdue call settled first. */
export async function readMachineToolCall(
	db: DbQueryClient,
	params: { orgId: string; id: string; at?: string },
): Promise<MachineToolCallRow | null> {
	const machineToolCalls = coreTable(db, schemaMachineToolCalls);
	const at = params.at ?? new Date().toISOString();
	const [, rows] = await db.batch([
		buildSettleOverdueStatement(db, {
			orgId: params.orgId,
			at,
			scope: { id: params.id },
		}),
		db
			.select()
			.from(machineToolCalls)
			.where(
				and(
					eq(machineToolCalls.orgId, params.orgId),
					eq(machineToolCalls.id, params.id),
				),
			)
			.limit(1),
	]);
	return rows[0] ?? null;
}

/** Stop a command before a reporter can claim it. */
export async function stopPendingMachineCommand(
	db: DbQueryClient,
	params: { orgId: string; id: string },
): Promise<boolean> {
	const calls = coreTable(db, schemaMachineToolCalls);
	const [stopped] = await db
		.update(calls)
		.set({
			status: "done",
			result: "Stopped before it started",
			finishedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(calls.orgId, params.orgId),
				eq(calls.id, params.id),
				eq(calls.tool, "run_command"),
				eq(calls.status, "pending"),
			),
		)
		.returning({ id: calls.id });
	return stopped !== undefined;
}

/** Note that a machine's runner reached the queue, at most once a minute. */
function buildRecordPollStatement(
	db: DbQueryClient,
	params: { orgId: string; machineName: string },
	at: string,
) {
	const machineToolPolls = coreTable(db, schemaMachineToolPolls);
	return db
		.insert(machineToolPolls)
		.values({
			orgId: params.orgId,
			machineName: params.machineName.toLowerCase(),
			lastPolledAt: at,
		})
		.onConflictDoUpdate({
			target: [machineToolPolls.orgId, machineToolPolls.machineName],
			set: { lastPolledAt: at },
			setWhere: lte(
				machineToolPolls.lastPolledAt,
				new Date(Date.parse(at) - 60_000).toISOString(),
			),
		});
}

export async function recordMachineToolPoll(
	db: DbQueryClient,
	params: { orgId: string; machineName: string; at?: string },
) {
	await buildRecordPollStatement(
		db,
		params,
		params.at ?? new Date().toISOString(),
	);
}

export interface ClaimMachineToolCallsParams {
	orgId: string;
	machineName: string;
	reporterId: string;
	reporterAccount?: string;
	/** Absent on HTTP polls, zero on sockets opened before lease fencing. */
	epoch?: number;
	limit: number;
	results?: {
		callId: string;
		ok: boolean;
		partial?: true;
		result?: string;
		error?: string;
	}[];
	at?: string;
}

/** A result this round trip stored, with what the change ledger needs. */
export interface StoredMachineToolCallResult {
	id: string;
	machineName: string;
	tool: StoredMachineToolName;
	requestedByType: MachineToolCallRequesterType;
	requestedById: string;
	status: "done" | "failed";
	result: string | null;
	error: string | null;
}

export interface ClaimMachineToolCallsResult {
	fenced?: true;
	answeredCallIds?: string[];
	/** How many of the sent results were stored. */
	stored: number;
	/** The results that were stored: only calls this reporter had claimed. */
	storedCalls: StoredMachineToolCallResult[];
	calls: MachineToolCallRow[];
}

export async function acquireSharedMachineLease(
	db: DbQueryClient,
	params: { orgId: string; machineName: string; epoch: number },
): Promise<boolean> {
	const polls = coreTable(db, schemaMachineToolPolls);
	const rows = await db
		.insert(polls)
		.values({
			orgId: params.orgId,
			machineName: params.machineName.toLowerCase(),
			lastPolledAt: new Date().toISOString(),
			connectionEpoch: params.epoch,
		})
		.onConflictDoUpdate({
			target: [polls.orgId, polls.machineName],
			set: { connectionEpoch: params.epoch },
			setWhere: lt(polls.connectionEpoch, params.epoch),
		})
		.returning({ epoch: polls.connectionEpoch });
	return rows.length > 0;
}

/**
 * One runner's round trip, as a single batch: store the results of calls this
 * reporter claimed, settle the machine's overdue calls, and claim the oldest
 * waiting calls. A result for a call another reporter claimed, or one that is
 * no longer claimed, changes nothing.
 */
export async function claimMachineToolCalls(
	db: DbQueryClient,
	params: ClaimMachineToolCallsParams,
): Promise<ClaimMachineToolCallsResult> {
	const machineToolCalls = coreTable(db, schemaMachineToolCalls);
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
	const at = params.at ?? new Date().toISOString();
	const limit = Math.min(Math.max(1, Math.trunc(params.limit)), 10);
	const polls = coreTable(db, schemaMachineToolPolls);
	// The poll upsert at the start of this batch locks the same row used by
	// lease acquisition. The fence therefore holds through the final claim.
	const connectionFence =
		params.epoch === undefined
			? undefined
			: exists(
					db
						.select({ epoch: polls.connectionEpoch })
						.from(polls)
						.where(
							and(
								eq(polls.orgId, params.orgId),
								eq(polls.machineName, params.machineName.toLowerCase()),
								eq(polls.connectionEpoch, params.epoch),
							),
						),
				);
	const machine = and(
		connectionFence,
		eq(machineToolCalls.orgId, params.orgId),
		eq(machineToolCalls.machineName, params.machineName),
	);
	const localChatOwner = params.reporterAccount?.startsWith("user:")
		? params.reporterAccount.slice("user:".length)
		: undefined;
	const storedField = (input: SQLWrapper, key: string) =>
		jsonRead(
			db,
			coreStore(db) === "postgres" ? sql`(${input}::jsonb)` : input,
			[key],
		);
	const reporterMayUse = (row: {
		tool: SQLWrapper;
		input: SQLWrapper;
		requestedByType: SQLWrapper;
		requestedById: SQLWrapper;
	}) => {
		const approvedOwner = storedField(row.input, "approvedMachineOwner");
		return sql`(${approvedOwner} IS NULL OR ${approvedOwner} = ${localChatOwner ?? null})
			AND (${row.tool} <> ${MACHINE_LOCAL_CHAT_TURN_TOOL} OR (${row.requestedByType} = 'user' AND ${row.requestedById} = ${localChatOwner ?? null}))`;
	};
	const partials = (params.results ?? []).flatMap((outcome) => {
		if (!outcome.partial || !outcome.ok || !outcome.result || !localChatOwner)
			return [];
		const text = outcome.result.slice(0, MACHINE_TOOL_RESULT_MAX_CHARS);
		return [
			db
				.update(machineToolCalls)
				.set({ result: text })
				.where(
					and(
						machine,
						eq(machineToolCalls.id, outcome.callId),
						eq(machineToolCalls.tool, MACHINE_LOCAL_CHAT_TURN_TOOL),
						eq(machineToolCalls.status, "claimed"),
						eq(machineToolCalls.claimedByReporterId, params.reporterId),
						reporterMayUse(machineToolCalls),
						or(
							isNull(machineToolCalls.result),
							sql`length(${machineToolCalls.result}) < length(${text})`,
						),
					),
				),
		];
	});
	const outcomes = new Map(
		(params.results ?? [])
			.filter((outcome) => !outcome.partial)
			.map((outcome) => [
				outcome.callId,
				{
					status: outcome.ok ? ("done" as const) : ("failed" as const),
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
				},
			]),
	);
	const stores = [...outcomes].map(([id, answer]) =>
		db
			.update(machineToolCalls)
			.set({ ...answer, finishedAt: at })
			.where(
				and(
					machine,
					eq(machineToolCalls.id, id),
					reporterMayUse(machineToolCalls),
					eq(machineToolCalls.status, "claimed"),
					eq(machineToolCalls.claimedByReporterId, params.reporterId),
				),
			)
			.returning({
				id: machineToolCalls.id,
				machineName: machineToolCalls.machineName,
				tool: machineToolCalls.tool,
				requestedByType: machineToolCalls.requestedByType,
				requestedById: machineToolCalls.requestedById,
				status: machineToolCalls.status,
				result: machineToolCalls.result,
				error: machineToolCalls.error,
			}),
	);
	const next = alias(machineToolCalls, "next");
	const earlier = alias(machineToolCalls, "earlier");
	const fileMutations: StoredMachineToolName[] = ["edit_file", "write_file"];
	const workspaceOf = (input: SQLWrapper) => storedField(input, "workspace");
	// One file mutation per workspace may be in flight, across socket pushes
	// and polls. Use the same order as the queue, including its tie breaker.
	const blockedMutation = exists(
		db
			.select({ id: earlier.id })
			.from(earlier)
			.where(
				and(
					eq(earlier.orgId, next.orgId),
					eq(earlier.machineName, next.machineName),
					// Names the open statuses so the index reaches them directly.
					inArray(earlier.status, ["claimed", "pending"]),
					inArray(earlier.tool, fileMutations),
					eq(workspaceOf(earlier.input), workspaceOf(next.input)),
					or(
						eq(earlier.status, "claimed"),
						and(
							eq(earlier.status, "pending"),
							gt(earlier.expiresAt, at),
							or(
								lt(earlier.createdAt, next.createdAt),
								and(
									eq(earlier.createdAt, next.createdAt),
									lt(earlier.id, next.id),
								),
							),
						),
					),
				),
			),
	);
	const claim = db
		.update(machineToolCalls)
		.set({
			status: "claimed",
			claimedByReporterId: params.reporterId,
			claimedAt: at,
		})
		.where(
			and(
				machine,
				eq(machineToolCalls.status, "pending"),
				// bound-params: a subquery limited to ten rows, not a bound list
				inArray(
					machineToolCalls.id,
					db
						.select({ id: next.id })
						.from(next)
						.where(
							and(
								eq(next.orgId, params.orgId),
								eq(next.machineName, params.machineName),
								eq(next.status, "pending"),
								gt(next.expiresAt, at),
								reporterMayUse(next),
								or(notInArray(next.tool, fileMutations), not(blockedMutation)),
							),
						)
						.orderBy(asc(next.createdAt), asc(next.id))
						.limit(limit),
				),
			),
		)
		.returning();
	const recordPoll = buildRecordPollStatement(db, params, at);
	const receipts = connectionFence
		? [...outcomes].map(([id, answer]) =>
				db
					.select({ id: machineToolCalls.id })
					.from(machineToolCalls)
					.where(
						and(
							machine,
							eq(machineToolCalls.id, id),
							reporterMayUse(machineToolCalls),
							eq(machineToolCalls.claimedByReporterId, params.reporterId),
							eq(machineToolCalls.status, answer.status),
							answer.result === null
								? isNull(machineToolCalls.result)
								: eq(machineToolCalls.result, answer.result),
							answer.error === null
								? isNull(machineToolCalls.error)
								: eq(machineToolCalls.error, answer.error),
						),
					),
			)
		: [];
	// Results are stored before overdue calls are settled, so an answer that
	// arrives late still beats a timeout nobody has seen yet.
	const round = await db.batch([
		recordPoll,
		...partials,
		...stores,
		buildSettleOverdueStatement(db, {
			orgId: params.orgId,
			at,
			scope: { machineName: params.machineName },
			connectionFence,
		}),
		claim,
		...receipts,
		...(connectionFence
			? [
					db
						.select({ epoch: polls.connectionEpoch })
						.from(polls)
						.where(
							and(
								eq(polls.orgId, params.orgId),
								eq(polls.machineName, params.machineName.toLowerCase()),
							),
						),
				]
			: []),
	]);
	const rest = round.slice(1 + partials.length);
	if (
		connectionFence &&
		(rest.at(-1) as { epoch: number }[])[0]?.epoch !== params.epoch
	)
		return { fenced: true, stored: 0, calls: [], storedCalls: [] };
	const claimed = rest[stores.length + 1] as MachineToolCallRow[];
	// A store sets the status to "done" or "failed" only.
	const storedCalls = (
		rest.slice(0, stores.length) as StoredMachineToolCallResult[][]
	).flat();
	return {
		stored: storedCalls.length,
		storedCalls,
		answeredCallIds: receipts.length
			? (
					rest.slice(
						stores.length + 2,
						stores.length + 2 + receipts.length,
					) as { id: string }[][]
				)
					.flat()
					.map((row) => row.id)
			: storedCalls.map((row) => row.id),
		calls: [...claimed].sort(
			(a, b) =>
				a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id),
		),
	};
}

/** A listed call: everything but the result, of which only the length. */
export interface ListedMachineToolCallRow {
	id: string;
	machineName: string;
	tool: StoredMachineToolName;
	input: string;
	status: MachineToolCallRow["status"];
	requestedByType: MachineToolCallRequesterType;
	requestedById: string;
	createdAt: string;
	claimedAt: string | null;
	finishedAt: string | null;
	error: string | null;
	resultChars: number | null;
}

/**
 * Calls of exactly one organization made in `[from, until)`, ordered by
 * creation time and id, starting after the cursor when given. The result text is never
 * read, only its length.
 *
 * Listing every status lets the `(org_id, machine_name, status, created_at)`
 * index seek the time range for a named machine. Without a machine the index
 * narrows to the organization only, and its rows are filtered by time; the
 * caller bounds the range.
 */
export async function listMachineToolCallsInRange(
	db: DbQueryClient,
	params: {
		orgId: string;
		from: string;
		until: string;
		machineName?: string;
		/** Only the tools that change a workspace or run a command. */
		writesOnly: boolean;
		order: "oldest" | "newest";
		after?: { createdAt: string; id: string };
		limit: number;
	},
): Promise<ListedMachineToolCallRow[]> {
	const machineToolCalls = coreTable(db, schemaMachineToolCalls);
	const { after } = params;
	const orderBy = params.order === "newest" ? desc : asc;
	const beyondCursor = params.order === "newest" ? lt : gt;
	return db
		.select({
			id: machineToolCalls.id,
			machineName: machineToolCalls.machineName,
			tool: machineToolCalls.tool,
			input: machineToolCalls.input,
			status: machineToolCalls.status,
			requestedByType: machineToolCalls.requestedByType,
			requestedById: machineToolCalls.requestedById,
			createdAt: machineToolCalls.createdAt,
			claimedAt: machineToolCalls.claimedAt,
			finishedAt: machineToolCalls.finishedAt,
			error: machineToolCalls.error,
			resultChars: sql<number | null>`length(${machineToolCalls.result})`.as(
				"result_chars",
			),
		})
		.from(machineToolCalls)
		.where(
			and(
				eq(machineToolCalls.orgId, params.orgId),
				params.machineName === undefined
					? undefined
					: and(
							eq(machineToolCalls.machineName, params.machineName),
							inArray(machineToolCalls.status, [
								...MACHINE_TOOL_CALL_STATUS_VALUES,
							]),
						),
				gte(machineToolCalls.createdAt, params.from),
				lt(machineToolCalls.createdAt, params.until),
				params.writesOnly
					? inArray(machineToolCalls.tool, [...MACHINE_WRITE_TOOL_NAMES])
					: undefined,
				after === undefined
					? undefined
					: or(
							beyondCursor(machineToolCalls.createdAt, after.createdAt),
							and(
								eq(machineToolCalls.createdAt, after.createdAt),
								beyondCursor(machineToolCalls.id, after.id),
							),
						),
			),
		)
		.orderBy(orderBy(machineToolCalls.createdAt), orderBy(machineToolCalls.id))
		.limit(Math.min(Math.max(1, Math.trunc(params.limit)), 101));
}
