import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, asc, eq, gt, isNull, lte, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonRead } from "../../core-store/pg-sql";
import { getLogStores } from "../../log-stores";
import {
	type KernelConversation,
	type KernelConversationOrigin,
} from "../../schema/kernel-conversations";
import type { KernelRuntimeEvent } from "../../schema/runtime-event-ledgers";
import { kernelConversations, kernelRuntimeEvents } from "../../schema-pg/core";
import type { LogArchiveSource } from "../../utils/log-archive";
import {
	archiveColumnFilter,
	mergeLogStoreRows,
	readArchivedLogRows,
	readLogStoresAndArchives,
} from "../../utils/log-store";
import type { DbQueryClient } from "../../query-client";
import { readPartitionOpeningTurns } from "../kernel-runtime-events/partition-reads";

type ConversationCreation = Pick<
	KernelConversation,
	"conversationId" | "createdAt"
>;

/**
 * The index copies the creating event's timestamp on insert. Require that
 * exact timestamp so a newer turn cannot stand in for expired history.
 * Include earlier history to catch a projection created after the first turn.
 * Cap each lookup at two ingress events so timestamp ties stay ambiguous.
 */
export async function listKernelConversationOpeningTurns(
	db: DbClient,
	organizationId: string,
	conversations: readonly [ConversationCreation, ...ConversationCreation[]],
) {
	const read = async (store: DbQueryClient) => {
		const statement = ({ conversationId, createdAt }: ConversationCreation) =>
			store
				.select({
					id: kernelRuntimeEvents.id,
					conversationId: kernelRuntimeEvents.conversationId,
					createdAt: kernelRuntimeEvents.createdAt,
					origin: jsonRead(kernelRuntimeEvents.payload, ["origin"]).as(
						"origin",
					),
					authorType: jsonRead(kernelRuntimeEvents.payload, [
						"author",
						"type",
					]).as("author_type"),
					authorId: jsonRead(kernelRuntimeEvents.payload, ["author", "id"]).as(
						"author_id",
					),
				})
				.from(kernelRuntimeEvents)
				.where(
					and(
						eq(kernelRuntimeEvents.organizationId, organizationId),
						eq(kernelRuntimeEvents.conversationId, conversationId),
						lte(kernelRuntimeEvents.createdAt, createdAt),
						eq(kernelRuntimeEvents.kind, "message.received"),
						sql`${jsonRead(kernelRuntimeEvents.payload, ["role"])} = 'user'`,
					),
				)
				.orderBy(asc(kernelRuntimeEvents.createdAt))
				.limit(2);
		const [first, ...rest] = conversations;
		return (
			await store.batch([statement(first), ...rest.map(statement)])
		).flat();
	};
	const main = getLogStores(db)?.main;
	const pages = await readLogStoresAndArchives(
		db,
		async (store): Promise<Awaited<ReturnType<typeof read>>> =>
			store === main
				? read(store)
				: readPartitionOpeningTurns(store, organizationId, conversations),
		{
			readArchive: (source) =>
				readArchivedOpeningTurns(source, organizationId, conversations),
		},
	);
	return pages ? mergeLogStoreRows(pages) : read(db);
}

async function readArchivedOpeningTurns(
	source: LogArchiveSource,
	organizationId: string,
	conversations: readonly ConversationCreation[],
) {
	const text = (value: JsonValue | undefined) =>
		value === undefined || value === null || typeof value === "string"
			? (value ?? null)
			: JSON.stringify(value);
	const rows = await readArchivedLogRows<KernelRuntimeEvent>(
		source,
		{
			table: "kernel_runtime_events",
			ownerId: organizationId,
			order: "asc",
			filters: {
				...archiveColumnFilter(
					"conversation_id",
					conversations.map(({ conversationId }) => conversationId),
				),
				...archiveColumnFilter("kind", "message.received"),
			},
		},
		(row) => row.payload?.role === "user",
	);
	return conversations.flatMap(({ conversationId, createdAt }) =>
		rows
			.filter(
				(row) =>
					row.conversationId === conversationId && row.createdAt <= createdAt,
			)
			.slice(0, 2)
			.map(({ id, createdAt, payload }) => {
				const author = isRecord(payload?.author) ? payload.author : {};
				return {
					id,
					conversationId,
					createdAt,
					origin: text(payload?.origin),
					authorType: text(author.type as JsonValue),
					authorId: text(author.id as JsonValue),
				};
			}),
	);
}

export async function stampUnstampedKernelConversationOrigins(
	db: DbClient,
	organizationId: string,
	conversations: readonly [
		ConversationCreation & { origin: KernelConversationOrigin },
		...(ConversationCreation & { origin: KernelConversationOrigin })[],
	],
) {
	const statement = ({
		conversationId,
		createdAt,
		origin,
	}: (typeof conversations)[number]) =>
		db
			.update(kernelConversations)
			.set({ origin })
			.where(
				and(
					eq(kernelConversations.organizationId, organizationId),
					eq(kernelConversations.conversationId, conversationId),
					eq(kernelConversations.createdAt, createdAt),
					isNull(kernelConversations.origin),
					isNull(kernelConversations.deletedAt),
				),
			)
			.returning({
				conversationId: kernelConversations.conversationId,
				origin: kernelConversations.origin,
			});
	const [first, ...rest] = conversations;
	return (await db.batch([statement(first), ...rest.map(statement)])).flat();
}

/** Every row without an origin, counted by what a backfill has to decide. */
export async function countUnstampedKernelConversations(db: DbClient) {
	const deleted = sql<number>`CASE WHEN ${kernelConversations.deletedAt} IS NULL THEN 0 ELSE 1 END`;
	const hasMessages = sql<number>`CASE WHEN ${kernelConversations.messageCount} > 0 THEN 1 ELSE 0 END`;
	const homeChannel = sql<number>`CASE WHEN COALESCE(${kernelConversations.channel}, 'home') = 'home' THEN 1 ELSE 0 END`;
	const rows = await db
		.select({
			deleted: deleted.as("deleted"),
			hasMessages: hasMessages.as("has_messages"),
			homeChannel: homeChannel.as("home_channel"),
			total: sql<number>`COUNT(*)`.as("total"),
		})
		.from(kernelConversations)
		.where(isNull(kernelConversations.origin))
		.groupBy(deleted, hasMessages, homeChannel)
		.orderBy(deleted, hasMessages, homeChannel);
	return rows.map((row) => ({
		deleted: Number(row.deleted) === 1,
		hasMessages: Number(row.hasMessages) === 1,
		homeChannel: Number(row.homeChannel) === 1,
		rows: Number(row.total),
	}));
}

/**
 * Rows without an origin that still have a transcript to read it from, in id
 * order across every organization.
 */
export async function listUnstampedKernelConversations(
	db: DbClient,
	input: { afterId: string | null; limit: number },
) {
	return db
		.select({
			id: kernelConversations.id,
			organizationId: kernelConversations.organizationId,
			conversationId: kernelConversations.conversationId,
			createdAt: kernelConversations.createdAt,
		})
		.from(kernelConversations)
		.where(
			and(
				isNull(kernelConversations.origin),
				isNull(kernelConversations.deletedAt),
				gt(kernelConversations.messageCount, 0),
				input.afterId ? gt(kernelConversations.id, input.afterId) : undefined,
			),
		)
		.orderBy(asc(kernelConversations.id))
		.limit(input.limit);
}
