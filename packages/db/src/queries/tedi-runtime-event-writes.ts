import { type SQL, type SQLWrapper, and, eq, lt, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import { getLogStores } from "../log-stores";
import type { DbQueryClient } from "../query-client";
import { tediRuntimeEvents as schemaTediRuntimeEvents } from "../schema/runtime-event-ledgers";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import { findLogArchiveRow } from "../utils/log-archive";
import { overlappingLogPartitions } from "../utils/log-store";
import { d1RetentionCutoff } from "./d1-retention";
import { D1_RETENTION_TABLES } from "./d1-retention-tables";

export type TediRuntimeEventRow = typeof schemaTediRuntimeEvents.$inferSelect;
export type TediRuntimeEventInsert =
	typeof schemaTediRuntimeEvents.$inferInsert;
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
	if (!stores || !since || coreStore(db) !== "postgres") return undefined;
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
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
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
	const read = (store: DbQueryClient) => {
		const tediRuntimeEvents = coreTable(store, schemaTediRuntimeEvents);
		return store
			.select()
			.from(tediRuntimeEvents)
			.where(
				and(
					eq(tediRuntimeEvents.id, id),
					eq(tediRuntimeEvents.organizationId, scope.organizationId),
					scope.tediId ? eq(tediRuntimeEvents.tediId, scope.tediId) : undefined,
				),
			)
			.limit(1);
	};
	const stores = getLogStores(db);
	// Idempotency checks usually find the row in the primary; only a miss
	// needs every historical partition.
	const primary = (await read(stores?.main ?? db))[0];
	if (primary) return primary;
	if (recentTediRuntimeEventPrimary(db, options.since)) return null;
	if (stores) {
		const partitions = await overlappingLogPartitions(stores.partitions, {});
		const found = (await Promise.all(partitions.map(read))).flat()[0];
		if (found) return found;
	}
	return (
		(await findLogArchiveRow<TediRuntimeEventRow>(
			getLogStores(db)?.archives ?? [],
			{ table: "tedi_runtime_events", ownerId: scope.organizationId },
			(row) => row.id === id && (!scope.tediId || row.tediId === scope.tediId),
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
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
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
