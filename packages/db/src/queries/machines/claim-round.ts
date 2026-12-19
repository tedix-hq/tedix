import {
	and,
	asc,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	lt,
	not,
	notInArray,
	or,
	sql,
	type SQLWrapper,
} from "drizzle-orm";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import {
	MACHINE_LOCAL_CHAT_TURN_TOOL,
	type StoredMachineToolName,
} from "@tedix/api-contract/schemas/machine-tool-names";
import {
	MACHINE_TOOL_ERROR_MAX_CHARS,
	MACHINE_TOOL_RESULT_MAX_CHARS,
} from "@tedix/api-contract/schemas/machine-constants";
import { coreTable } from "../../core-store/client";
import { coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import {
	machineToolCalls as schemaMachineToolCalls,
	machineToolPolls as schemaMachineToolPolls,
	type MachineToolCallRequesterType,
	type MachineToolCallRow,
} from "../../schema/machines";
import { buildSettleOverdueStatement } from "./call-timeouts";
import { buildRecordPollStatement } from "./polls";

export interface ClaimMachineToolCallsParams {
	orgId: string;
	machineName: string;
	reporterId: string;
	reporterAccount?: string;
	deviceId?: string;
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
	const retryDevice = storedField(next.input, "workspaceCommandRetryDevice");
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
								or(isNull(retryDevice), eq(retryDevice, params.deviceId ?? "")),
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
