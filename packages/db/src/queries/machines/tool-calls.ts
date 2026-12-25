import {
	and,
	asc,
	desc,
	eq,
	gt,
	gte,
	inArray,
	isNull,
	lt,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import { MACHINE_TOOL_CALL_STATUS_VALUES } from "@tedix/api-contract/schemas/machine-tool-calls";
import {
	MACHINE_WRITE_TOOL_NAMES,
	machineCallClaimWindowMs,
	type StoredMachineToolName,
} from "@tedix/api-contract/schemas/machine-tool-names";
import type { DbQueryClient } from "../../query-client";
import { machineToolCalls, workstationLeases } from "../../schema-pg/core";
import type { MachineToolCallRequesterType } from "../../schema/machines";
import { buildSettleOverdueStatement } from "./call-timeouts";
import type { MachineCommandRecovery } from "../durable-sqlite/organization-machine-rpc";

export async function readMachineHistoryPreflight(db: DbQueryClient) {
	const calls = await db
		.select({
			orgId: machineToolCalls.orgId,
			id: machineToolCalls.id,
			finishedAt: machineToolCalls.finishedAt,
		})
		.from(machineToolCalls)
		.limit(10_001);
	if (calls.length > 10_000)
		throw new Error("Machine history exceeds report limit");
	const [leases] = await db
		.select({
			inlineLeases: sql<number>`count(*)::int`,
			withoutOrganization: sql<number>`count(*) FILTER (WHERE ${workstationLeases.orgId} IS NULL)::int`,
		})
		.from(workstationLeases)
		.where(isNull(workstationLeases.payloadRevision));
	return { calls, leases };
}

/** One page of an organization's calls that finished after a time, by id. */
export async function listFinishedMachineCalls(
	db: DbQueryClient,
	params: {
		orgId: string;
		finishedAfter: string;
		afterId: string;
		limit: number;
	},
): Promise<MachineToolCallRow[]> {
	return db
		.select()
		.from(machineToolCalls)
		.where(
			and(
				eq(machineToolCalls.orgId, params.orgId),
				gte(machineToolCalls.finishedAt, params.finishedAfter),
				gt(machineToolCalls.id, params.afterId),
			),
		)
		.orderBy(asc(machineToolCalls.id))
		.limit(params.limit);
}

/** How many calls may wait for one machine before new ones are refused. */
export const MACHINE_TOOL_CALL_MAX_WAITING = 20;
type MachineToolCallRow = typeof machineToolCalls.$inferSelect;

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

/** One call of exactly one organization, with an overdue call settled first. */
export async function readMachineToolCall(
	db: DbQueryClient,
	params: { orgId: string; id: string; at?: string },
): Promise<MachineToolCallRow | null> {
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
	params: { orgId: string; id: string; stopExpiredAt?: string },
): Promise<boolean> {
	const calls = machineToolCalls;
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
				or(
					eq(calls.status, "pending"),
					params.stopExpiredAt
						? and(
								eq(calls.status, "expired"),
								eq(calls.expiresAt, params.stopExpiredAt),
							)
						: undefined,
				),
			),
		)
		.returning({ id: calls.id });
	return stopped !== undefined;
}

/** Keep the original ID. Moving its expiry consumes the only recovery. */
export async function recoverMachineCommand(
	db: DbQueryClient,
	params: MachineCommandRecovery,
): Promise<boolean> {
	if (params.at >= params.deadline || params.firstExpiry >= params.at)
		return false;
	const calls = machineToolCalls;
	const [recovered] = await db
		.update(calls)
		.set({ status: "pending", expiresAt: params.deadline, finishedAt: null })
		.where(
			and(
				eq(calls.orgId, params.orgId),
				eq(calls.id, params.id),
				eq(calls.tool, "run_command"),
				eq(calls.status, "expired"),
				eq(calls.expiresAt, params.firstExpiry),
				isNull(calls.claimedAt),
				isNull(calls.claimedByReporterId),
				isNull(calls.result),
				isNull(calls.error),
			),
		)
		.returning({ id: calls.id });
	return recovered !== undefined;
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
