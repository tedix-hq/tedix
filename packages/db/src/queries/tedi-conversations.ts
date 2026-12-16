import { and, desc, eq, isNotNull, lt, notExists, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { tediRuntimeEvents as schemaTediRuntimeEvents } from "../schema/cognitive-runtime";
import { tediSessionStates as schemaTediSessionStates } from "../schema/tedi-sessions";
import { type TenantScope, normalizeTenantScope } from "../tenant-scope";
import {
	compareCreatedAtId,
	mergeLogStoreRows,
	readLogStores,
} from "../utils/log-store";
import type { TediRuntimeEventRow } from "./tedi-runtime-events";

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
		before?: string;
		limit: number;
	} & TenantScope,
): Promise<TediRuntimeEventRow[]> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	const tediSessionStates = coreTable(db, schemaTediSessionStates);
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
				input.before
					? lt(tediRuntimeEvents.createdAt, input.before)
					: undefined,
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
	db: DbClient,
	input: {
		tediId: string;
		conversationId: string;
		before?: string;
		limit: number;
	} & TenantScope,
): Promise<TediRuntimeEventRow[]> {
	const tediRuntimeEvents = coreTable(db, schemaTediRuntimeEvents);
	input = { ...input, ...normalizeTenantScope(input) };
	const pages = await readLogStores(
		db,
		(store) => listTediConversationTranscriptRows(store, input),
		{ to: input.before },
	);
	if (pages)
		return mergeLogStoreRows(pages, {
			compare: compareCreatedAtId("desc"),
			limit: input.limit,
		});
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
				input.before
					? lt(tediRuntimeEvents.createdAt, input.before)
					: undefined,
			),
		)
		.orderBy(desc(tediRuntimeEvents.createdAt))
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
