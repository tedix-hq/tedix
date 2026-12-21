import { Buffer } from "node:buffer";
import { and, desc, eq, isNotNull, notExists, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { coreStore } from "../core-store/dialect";
import { tediRuntimeEvents as schemaTediRuntimeEvents } from "../schema/runtime-event-ledgers";
import { tediSessionStates as schemaTediSessionStates } from "../schema/tedi-sessions";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import { mergeLogStoreRows, readLogStores } from "../utils/log-store";
import {
	runtimeRowsBefore,
	type TediRuntimeEventCursor,
	type TediRuntimeEventRow,
} from "./tedi-runtime-event-writes";
import type { DbQueryClient } from "../query-client";

export type TediConversationCompactionEventRow = Pick<
	TediRuntimeEventRow,
	"payload" | "createdAt"
>;

export async function listTediRunConversationHints(
	db: DbClient,
	input: { tediId: string; runId: string; limit: number } & TenantScope,
): Promise<Array<Pick<TediRuntimeEventRow, "conversationId" | "kind">>> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	return db
		.select({
			conversationId: tediRuntimeEvents.conversationId,
			kind: tediRuntimeEvents.kind,
		})
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				eq(tediRuntimeEvents.tediId, input.tediId),
				eq(tediRuntimeEvents.runId, input.runId),
			),
		)
		.orderBy(desc(tediRuntimeEvents.createdAt))
		.limit(input.limit);
}

export async function listTediConversationIndexRows(
	db: DbClient,
	input: {
		organizationId: string;
		tediId: string;
		before?: TediRuntimeEventCursor | string;
		limit: number;
	} & TenantScope,
): Promise<TediRuntimeEventRow[]> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	const tediSessionStates = coreTable(db, schemaTediSessionStates);
	const newer = alias(tediRuntimeEvents, "newer_event");
	input = { ...input, ...normalizeTenantScope(input) };
	return db
		.select()
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				eq(tediRuntimeEvents.tediId, input.tediId),
				notExists(
					db
						.select({ one: sql`1` })
						.from(tediSessionStates)
						.where(
							and(
								eq(tediSessionStates.organizationId, input.organizationId),
								eq(tediSessionStates.tediId, input.tediId),
								eq(
									tediSessionStates.sessionKey,
									tediRuntimeEvents.conversationId,
								),
								isNotNull(tediSessionStates.deletedAt),
							),
						),
				),
				// Keep only the latest row per conversation across all pages.
				isNotNull(tediRuntimeEvents.conversationId),
				notExists(
					db
						.select({ one: sql`1` })
						.from(newer)
						.where(
							and(
								eq(newer.organizationId, tediRuntimeEvents.organizationId),
								eq(newer.tediId, tediRuntimeEvents.tediId),
								eq(newer.conversationId, tediRuntimeEvents.conversationId),
								sql`(${newer.createdAt}, ${newer.id}) > (${tediRuntimeEvents.createdAt}, ${tediRuntimeEvents.id})`,
							),
						),
				),
				runtimeRowsBefore(tediRuntimeEvents, input.before),
			),
		)
		.orderBy(desc(tediRuntimeEvents.createdAt), desc(tediRuntimeEvents.id))
		.limit(input.limit);
}

export async function isTediConversationDeleted(
	db: DbClient,
	input: { organizationId: string; tediId: string; conversationId: string },
): Promise<boolean> {
	const tediSessionStates = coreTable(db, schemaTediSessionStates);
	const rows = await db
		.select({ one: sql`1` })
		.from(tediSessionStates)
		.where(
			and(
				eq(tediSessionStates.organizationId, input.organizationId),
				eq(tediSessionStates.tediId, input.tediId),
				eq(tediSessionStates.sessionKey, input.conversationId),
				isNotNull(tediSessionStates.deletedAt),
			),
		)
		.limit(1);
	return rows.length > 0;
}

export async function listTediConversationTranscriptRows(
	db: DbQueryClient,
	input: {
		tediId: string;
		conversationId: string;
		before?: TediRuntimeEventCursor | string;
		limit: number;
	} & TenantScope,
): Promise<TediRuntimeEventRow[]> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	const pages = await readLogStores(
		db,
		(store) => listTediConversationTranscriptRows(store, input),
		{
			to:
				typeof input.before === "string"
					? input.before
					: input.before?.createdAt,
		},
	);
	if (pages)
		return mergeLogStoreRows(pages, {
			// The merge and each store's cursor must compare the same bytes.
			compare: (a, b) =>
				Buffer.compare(Buffer.from(b.createdAt), Buffer.from(a.createdAt)) ||
				Buffer.compare(Buffer.from(b.id), Buffer.from(a.id)),
			limit: input.limit,
		});
	const order =
		coreStore(db) === "postgres"
			? {
					createdAt: sql`${tediRuntimeEvents.createdAt} COLLATE "C"`,
					id: sql`${tediRuntimeEvents.id} COLLATE "C"`,
				}
			: tediRuntimeEvents;
	return db
		.select()
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				eq(tediRuntimeEvents.tediId, input.tediId),
				eq(tediRuntimeEvents.conversationId, input.conversationId),
				or(
					eq(tediRuntimeEvents.kind, "message.received"),
					eq(tediRuntimeEvents.kind, "message.delta"),
					eq(tediRuntimeEvents.kind, "message.completed"),
					eq(tediRuntimeEvents.kind, "run.completed"),
				),
				runtimeRowsBefore(order, input.before),
			),
		)
		.orderBy(desc(order.createdAt), desc(order.id))
		.limit(input.limit);
}

export async function getLatestTediConversationCompactionEvent(
	db: DbClient,
	input: { tediId: string; conversationId: string } & TenantScope,
): Promise<TediConversationCompactionEventRow | null> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	const [row] = await db
		.select({
			payload: tediRuntimeEvents.payload,
			createdAt: tediRuntimeEvents.createdAt,
		})
		.from(tediRuntimeEvents)
		.where(
			and(
				eq(tediRuntimeEvents.organizationId, input.organizationId),
				eq(tediRuntimeEvents.tediId, input.tediId),
				eq(tediRuntimeEvents.conversationId, input.conversationId),
				eq(tediRuntimeEvents.kind, "context.compacted"),
			),
		)
		.orderBy(desc(tediRuntimeEvents.createdAt), desc(tediRuntimeEvents.id))
		.limit(1);
	return row ?? null;
}
