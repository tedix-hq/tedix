import { type SQL, type SQLWrapper, and, eq, lt, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { getLogStores } from "../log-stores";
import type { DbQueryClient } from "../query-client";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import { findLogArchiveRow } from "../utils/log-archive";
import { overlappingLogPartitions } from "../utils/log-store";
import { d1RetentionCutoff } from "./d1-retention";
import { D1_RETENTION_TABLES } from "./d1-retention-tables";
import { tediRuntimeEvents as logTediRuntimeEvents } from "../schema/runtime-event-ledgers";
import { tediRuntimeEvents } from "../schema-pg/tables/tedis";
import { announceRunChange } from "../core-store/work-change";

export type TediRuntimeEventRow = typeof tediRuntimeEvents.$inferSelect;
export type TediRuntimeEventInsert = typeof tediRuntimeEvents.$inferInsert;
export type TediRuntimeEventKind = TediRuntimeEventInsert["kind"];
export type TediRuntimeEventCursor = Pick<
	TediRuntimeEventRow,
	"createdAt" | "id"
>;

export function runtimeRowsBefore(
	table: { createdAt: SQLWrapper; id: SQLWrapper },
	before: TediRuntimeEventCursor | string | undefined,
): SQL | undefined {
	if (!before) return undefined;
	if (typeof before === "string") return lt(table.createdAt, before);
	return sql`(${table.createdAt}, ${table.id}) < (${before.createdAt}, ${before.id})`;
}

/**
 * The Postgres primary when it alone holds every event at or after `since`.
 * Retention only moves events strictly older than its cutoff, so a recent
 * window never needs the historical D1 partitions, even on a cold isolate.
 */
export function recentTediRuntimeEventPrimary(
	db: DbQueryClient,
	since: string | undefined,
): DbQueryClient | undefined {
	const stores = getLogStores(db);
	if (!stores || !since) return undefined;
	if (!Number.isFinite(Date.parse(since))) return undefined;
	const retention = D1_RETENTION_TABLES.tedi_runtime_events!;
	const cutoff = d1RetentionCutoff(
		retention,
		new Date(),
		retention.minKeepDays,
	);
	return since >= cutoff ? stores.main : undefined;
}

export async function insertTediRuntimeEvent(
	db: DbClient,
	input: TediRuntimeEventInsert & TenantScope,
): Promise<TediRuntimeEventRow | null> {
	input = { ...input, ...normalizeTenantScope(input) };
	const metadataTraceId = input.runtimeMetadata?.traceId;
	const [row] = await db
		.insert(tediRuntimeEvents)
		.values({
			...input,
			traceId:
				input.traceId ??
				(typeof metadataTraceId === "string" ? metadataTraceId : undefined),
		})
		.onConflictDoNothing({ target: tediRuntimeEvents.id })
		.returning();
	// Streamed text arrives many times a second; its completion announces.
	if (row && !["message.delta", "message.reasoning"].includes(row.kind))
		announceRunChange(row.organizationId);
	return row ?? null;
}

export async function getTediRuntimeEventById(
	db: DbClient,
	scope: TenantScope & { tediId?: string },
	id: string,
	/** Callers that only need events created at or after this time skip historical storage on a miss. */
	options: { since?: string } = {},
): Promise<TediRuntimeEventRow | null> {
	scope = { ...scope, ...normalizeTenantScope(scope) };
	const matches = (
		table: typeof tediRuntimeEvents | typeof logTediRuntimeEvents,
	) =>
		and(
			eq(table.id, id),
			eq(table.organizationId, scope.organizationId),
			scope.tediId ? eq(table.tediId, scope.tediId) : undefined,
		);
	const stores = getLogStores(db);
	// Idempotency checks usually find the row in the primary; only a miss
	// needs every historical partition.
	const [primary] = await (stores?.main ?? db)
		.select()
		.from(tediRuntimeEvents)
		.where(matches(tediRuntimeEvents))
		.limit(1);
	if (primary) return primary;
	if (recentTediRuntimeEventPrimary(db, options.since)) return null;
	if (stores) {
		const partitions = await overlappingLogPartitions(stores.partitions, {});
		const found = (
			await Promise.all(
				partitions.map((partition) =>
					partition
						.select()
						.from(logTediRuntimeEvents)
						.where(matches(logTediRuntimeEvents))
						.limit(1),
				),
			)
		).flat()[0];
		if (found) return found;
	}
	return (
		(await findLogArchiveRow<TediRuntimeEventRow>(
			getLogStores(db)?.archives ?? [],
			{ table: "tedi_runtime_events", ownerId: scope.organizationId },
			(row) => row.id === id && (!scope.tediId || row.tediId === scope.tediId),
			{ id: { in: [id] } },
		)) ?? null
	);
}

export async function updateTediRuntimeEventPayload(
	db: DbClient,
	input: {
		id: string;
		payload: TediRuntimeEventInsert["payload"];
	} & TenantScope,
): Promise<TediRuntimeEventRow | null> {
	input = { ...input, ...normalizeTenantScope(input) };
	const [row] = await db
		.update(tediRuntimeEvents)
		.set({ payload: input.payload })
		.where(
			and(
				eq(tediRuntimeEvents.id, input.id),
				eq(tediRuntimeEvents.organizationId, input.organizationId),
			),
		)
		.returning();
	return row ?? null;
}
