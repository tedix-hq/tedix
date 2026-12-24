import { externalAgentAttributions } from "../../schema-pg/core";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, eq, sql, type SQL } from "drizzle-orm";
import type { DbClient } from "../../client";
import type { DbQueryClient } from "../../query-client";
import { getLogStores } from "../../log-stores";
import {
	type ExternalAgentAttribution,
	externalAgentAttributions as d1ExternalAgentAttributions,
} from "../../schema/external-agent-identity";
import { logCoreMcpAttributionKeys, logPartition } from "../../schema/logs-db";
import { readLogPartition } from "../log-partitions";

export function stableAttributionJson(value: unknown): string {
	if (Array.isArray(value)) {
		return `[${value.map((item) => stableAttributionJson(item)).join(",")}]`;
	}
	if (value && typeof value === "object") {
		return `{${Object.entries(value as Record<string, unknown>)
			.sort(([left], [right]) => left.localeCompare(right))
			.map(
				([key, item]) =>
					`${JSON.stringify(key)}:${stableAttributionJson(item)}`,
			)
			.join(",")}}`;
	}
	return JSON.stringify(value) ?? "undefined";
}

type AttributionKey = Pick<
	ExternalAgentAttribution,
	"organizationId" | "targetType" | "targetId" | "role" | "principalId"
>;

function attributionKeyWhere(
	table: typeof d1ExternalAgentAttributions | typeof externalAgentAttributions,
	key: AttributionKey,
) {
	return and(
		eq(table.organizationId, key.organizationId),
		eq(table.targetType, key.targetType),
		eq(table.targetId, key.targetId),
		eq(table.role, key.role),
		eq(table.principalId, key.principalId),
	);
}

async function readAttribution(
	db: DbClient,
	where: (
		table:
			| typeof d1ExternalAgentAttributions
			| typeof externalAgentAttributions,
	) => SQL | undefined,
	includeLogs: boolean,
): Promise<ExternalAgentAttribution | undefined> {
	const read = (
		store: DbQueryClient,
		table:
			| typeof d1ExternalAgentAttributions
			| typeof externalAgentAttributions,
	) => {
		return store.select().from(table).where(where(table)).limit(1);
	};
	// Retention copies before deleting, so read core before looking in logs.
	const [core] = await read(db, externalAgentAttributions);
	if (core || !includeLogs) return core;
	const pages = await Promise.all(
		(getLogStores(db)?.partitions ?? []).map(({ db: store }) =>
			read(store, d1ExternalAgentAttributions),
		),
	);
	return pages.find(([row]) => row)?.[0];
}

export function readExternalAgentAttributionByKey(
	db: DbClient,
	key: AttributionKey,
) {
	return readAttribution(
		db,
		(table) => attributionKeyWhere(table, key),
		key.targetType === "mcp_execution",
	);
}

/**
 * Retention moves a receipt out of core only once it is at least this many
 * days old, and always copies it into a logs partition first.
 */
export const EXTERNAL_AGENT_ATTRIBUTION_MIN_KEEP_DAYS = 7;

const DAY_MS = 86_400_000;

async function partitionMayHoldReceipt(
	store: DbQueryClient,
	occurredAtMs: number,
): Promise<boolean> {
	try {
		const partition = await readLogPartition(store);
		if (partition?.state !== "sealed" || partition.toTs === null) return true;
		// A receipt is written while its partition is active, at or after its
		// occurrence. Allow a day of clock slack.
		return Date.parse(partition.toTs) >= occurredAtMs - DAY_MS;
	} catch {
		return true;
	}
}

/**
 * Look for an existing MCP receipt before a write. Core is always read. A
 * logs partition is read only when it can hold the receipt: for an occurrence
 * newer than the retention floor, no row has been moved, so a partition sealed
 * before the occurrence cannot hold it. `routed` is true when the caller writes
 * receipts to logs: `skip` then names the active partition its own
 * conflict-checked insert already covers. A caller that writes to core can only
 * meet a recent receipt in logs if the organization was routed earlier, so it
 * reads no partition for a recent occurrence.
 */
export async function readExternalAgentMcpAttributionBeforeWrite(
	db: DbClient,
	key: AttributionKey,
	occurredAt: string,
	routed: boolean,
	skip?: DbQueryClient,
): Promise<ExternalAgentAttribution | undefined> {
	const read = (
		store: DbQueryClient,
		table:
			| typeof d1ExternalAgentAttributions
			| typeof externalAgentAttributions,
	) => {
		return store
			.select()
			.from(table)
			.where(attributionKeyWhere(table, key))
			.limit(1);
	};
	const [core] = await read(db, externalAgentAttributions);
	if (core) return core;
	const occurredAtMs = Date.parse(occurredAt);
	const recent =
		Number.isFinite(occurredAtMs) &&
		occurredAtMs >
			Date.now() - (EXTERNAL_AGENT_ATTRIBUTION_MIN_KEEP_DAYS - 1) * DAY_MS;
	if (recent && !routed) return undefined;
	const pages = await Promise.all(
		(getLogStores(db)?.partitions ?? []).map(async ({ db: store }) => {
			if (store === skip) return [];
			if (recent && !(await partitionMayHoldReceipt(store, occurredAtMs)))
				return [];
			return read(store, d1ExternalAgentAttributions);
		}),
	);
	return pages.find(([row]) => row)?.[0];
}

export function readExternalAgentAttributionById(
	db: DbClient,
	organizationId: string,
	id: string,
) {
	return readAttribution(
		db,
		(table) => and(eq(table.organizationId, organizationId), eq(table.id, id)),
		true,
	);
}

export function requireMcpAttributionLogs(db: DbClient): DbQueryClient {
	const logs = getLogStores(db)?.logs;
	if (!logs) throw new Error("MCP attribution pilot requires LOGS_DB");
	return logs;
}

/**
 * Reserve a core-bound key on the active logs primary. The direct insert
 * checks this fence in its own statement, while this statement checks for a
 * direct receipt. A reservation is never returned as execution evidence.
 */
export async function reserveCoreMcpAttributionKey(
	logs: DbQueryClient,
	key: AttributionKey,
): Promise<boolean> {
	const keys = logCoreMcpAttributionKeys;
	const receipt = d1ExternalAgentAttributions;
	const [reserved] = await logs
		.insert(keys)
		.select(
			logs
				.select({
					organizationId: sql<string>`${key.organizationId}`.as(
						"organization_id",
					),
					principalId: sql<string>`${key.principalId}`.as("principal_id"),
					targetId: sql<string>`${key.targetId}`.as("target_id"),
				})
				.from(logPartition)
				.where(
					and(
						eq(logPartition.state, "active"),
						sql`NOT EXISTS (SELECT 1 FROM ${receipt} WHERE ${attributionKeyWhere(receipt, key)})`,
					),
				),
		)
		.onConflictDoUpdate({
			target: [keys.organizationId, keys.principalId, keys.targetId],
			set: { targetId: sql`excluded.target_id` },
		})
		.returning({ targetId: keys.targetId });
	return reserved !== undefined;
}

export async function insertMcpAttributionInLogs(
	logs: DbQueryClient,
	row: ExternalAgentAttribution,
): Promise<ExternalAgentAttribution | undefined> {
	const keys = logCoreMcpAttributionKeys;
	const table = d1ExternalAgentAttributions;
	const inserted = await logs
		.insert(table)
		.select(
			logs
				.select({
					id: sql<string>`${row.id}`.as("id"),
					organizationId: sql<string>`${row.organizationId}`.as(
						"organization_id",
					),
					principalId: sql<string>`${row.principalId}`.as("principal_id"),
					sessionId: sql<string>`${row.sessionId}`.as("session_id"),
					targetType: sql<"mcp_execution">`'mcp_execution'`.as("target_type"),
					targetId: sql<string>`${row.targetId}`.as("target_id"),
					role: sql<"executor">`'executor'`.as("role"),
					workItemId: sql<null>`NULL`.as("work_item_id"),
					metadata: sql<
						Record<string, JsonValue>
					>`${JSON.stringify(row.metadata)}`.as("metadata"),
					occurredAt: sql<string>`${row.occurredAt}`.as("occurred_at"),
				})
				.from(logPartition)
				.where(
					and(
						eq(logPartition.state, "active"),
						sql`NOT EXISTS (
				SELECT 1 FROM ${keys}
				WHERE ${keys.organizationId} = ${row.organizationId}
					AND ${keys.principalId} = ${row.principalId}
					AND ${keys.targetId} = ${row.targetId}
			)`,
					),
				),
		)
		.onConflictDoNothing()
		.returning();
	return inserted[0];
}
