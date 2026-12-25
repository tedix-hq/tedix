import { and, asc, eq, isNull, lte, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import {
	type KernelConversation,
	type KernelConversationOrigin,
} from "../../schema/kernel-conversations";
import { kernelConversations } from "../../schema-pg/core";
import { kernelRuntimeEvents } from "../../schema/runtime-event-ledgers";
import { mergeLogStoreRows, readLogStores } from "../../utils/log-store";
import type { DbQueryClient } from "../../query-client";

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
		const events = coreTable(store, kernelRuntimeEvents);
		const statement = ({ conversationId, createdAt }: ConversationCreation) =>
			store
				.select({
					id: events.id,
					conversationId: events.conversationId,
					createdAt: events.createdAt,
					origin: jsonRead(store, events.payload, ["origin"]).as("origin"),
					authorType: jsonRead(store, events.payload, ["author", "type"]).as(
						"author_type",
					),
					authorId: jsonRead(store, events.payload, ["author", "id"]).as(
						"author_id",
					),
				})
				.from(events)
				.where(
					and(
						eq(events.organizationId, organizationId),
						eq(events.conversationId, conversationId),
						lte(events.createdAt, createdAt),
						eq(events.kind, "message.received"),
						sql`${jsonRead(store, events.payload, ["role"])} = 'user'`,
					),
				)
				.orderBy(asc(events.createdAt))
				.limit(2);
		const [first, ...rest] = conversations;
		return (
			await store.batch([statement(first), ...rest.map(statement)])
		).flat();
	};
	const pages = await readLogStores(db, read);
	return pages ? mergeLogStoreRows(pages) : read(db);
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
