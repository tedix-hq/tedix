import {
	and,
	asc,
	eq,
	lt,
	gte,
	ne,
	or,
	isNull,
	sql,
	inArray,
	desc,
} from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { chunkForBoundParams } from "../utils/batch";
import type { ConnectionOwner } from "./connection-instances";
import { jsonRead } from "../core-store/pg-sql";
import { apps } from "../schema-pg/tables/access";
import {
	providerEventChannels as channels,
	providerEventDeliveries as deliveries,
	providerEventSubscriptions as subscriptions,
} from "../schema-pg/tables/routing";
/** Revoke every subscription for the exact disconnected account, across personal workspaces. */
export async function disableProviderEventSubscriptionsByConnection(
	db: DbQueryClient,
	owner: ConnectionOwner,
	connectionInstanceId: string,
) {
	return db
		.update(subscriptions)
		.set({
			status: "disabled",
			leaseUntil: null,
			lastError:
				"Disabled on connection disconnect; remaining remote webhooks require provider cleanup",
			updatedAt: new Date().toISOString(),
		})
		.where(
			and(
				eq(subscriptions.connectionInstanceId, connectionInstanceId),
				owner.organizationId
					? and(
							eq(subscriptions.organizationId, owner.organizationId),
							eq(subscriptions.connectionScope, "tenant"),
						)
					: and(
							eq(subscriptions.personalOwnerUserId, owner.userId!),
							eq(subscriptions.connectionScope, "user"),
						),
				ne(subscriptions.status, "disabled"),
			),
		)
		.returning({ id: subscriptions.id });
}
export async function createProviderEventSubscription(
	db: DbQueryClient,
	row: typeof subscriptions.$inferInsert,
) {
	await db.insert(subscriptions).values(row);
}
export async function getProviderEventSubscription(
	db: DbQueryClient,
	organizationId: string,
	id: string,
) {
	return (
		await db
			.select()
			.from(subscriptions)
			.where(
				and(
					eq(subscriptions.organizationId, organizationId),
					eq(subscriptions.id, id),
				),
			)
			.limit(1)
	)[0];
}
export async function listProviderEventSubscriptions(
	db: DbQueryClient,
	organizationId: string,
	options: { personalOwnerUserId?: string; tediId?: string } = {},
) {
	const visibleToCaller = options.personalOwnerUserId
		? or(
				ne(subscriptions.connectionScope, "user"),
				eq(subscriptions.personalOwnerUserId, options.personalOwnerUserId),
			)
		: ne(subscriptions.connectionScope, "user");
	return (
		db
			.select()
			.from(subscriptions)
			.where(
				and(
					eq(subscriptions.organizationId, organizationId),
					visibleToCaller,
					options.tediId ? eq(subscriptions.tediId, options.tediId) : undefined,
				),
			)
			// Finished one-time triggers pile up; they must not push a live one out.
			.orderBy(
				asc(sql`${subscriptions.status} = 'disabled'`),
				desc(subscriptions.createdAt),
				desc(subscriptions.id),
			)
			.limit(100)
	);
}
/** Active triggers that will wake a tedi in this conversation, oldest first. */
export async function listConversationWakeSubscriptions(
	db: DbQueryClient,
	organizationId: string,
	conversationId: string,
) {
	return db
		.select({
			id: subscriptions.id,
			tediId: subscriptions.tediId,
			providerId: subscriptions.providerId,
			eventName: subscriptions.resourceKey,
			eventArguments: subscriptions.eventArguments,
			appName: apps.name,
			createdAt: subscriptions.createdAt,
			adapter: subscriptions.adapter,
			deliveryMode: subscriptions.deliveryMode,
			wakeConversationId: subscriptions.wakeConversationId,
			wakeOnce: subscriptions.wakeOnce,
			lastDispatchAt: subscriptions.lastDispatchAt,
		})
		.from(subscriptions)
		.leftJoin(
			apps,
			and(
				eq(apps.id, subscriptions.mcpAppId),
				eq(apps.organizationId, subscriptions.organizationId),
			),
		)
		.where(
			and(
				eq(subscriptions.organizationId, organizationId),
				eq(subscriptions.wakeConversationId, conversationId),
				eq(subscriptions.status, "active"),
			),
		)
		.orderBy(asc(subscriptions.createdAt), asc(subscriptions.id))
		.limit(20);
}
export async function updateProviderEventSubscription(
	db: DbQueryClient,
	organizationId: string,
	id: string,
	patch: Partial<
		Pick<
			typeof subscriptions.$inferInsert,
			| "status"
			| "expiresAt"
			| "nextReconcileAt"
			| "lastNotificationAt"
			| "lastDispatchAt"
			| "lastError"
			| "leaseUntil"
			| "eventCursor"
			| "mcpProtocolVersion"
		>
	>,
	expectedLeaseUntil?: string,
) {
	return db
		.update(subscriptions)
		.set({ ...patch, updatedAt: new Date().toISOString() })
		.where(
			and(
				eq(subscriptions.organizationId, organizationId),
				eq(subscriptions.id, id),
				...(expectedLeaseUntil !== undefined
					? [eq(subscriptions.leaseUntil, expectedLeaseUntil)]
					: []),
				...(patch.status && patch.status !== "disabled"
					? [ne(subscriptions.status, "disabled")]
					: []),
			),
		)
		.returning();
}
/**
 * Atomically admit one wake against the subscription's hourly budget. SQLite
 * evaluates every SET expression against the pre-update row, so the window
 * reset and the count read the same snapshot. Returns false when the budget
 * for the current window is spent or the subscription is disabled.
 */
export async function claimProviderEventWake(
	db: DbQueryClient,
	organizationId: string,
	id: string,
	now: string,
	windowStart: string,
	maxWakes: number,
) {
	const expired = sql`(${subscriptions.wakeWindowStartedAt} IS NULL OR ${subscriptions.wakeWindowStartedAt} < ${windowStart})`;
	return (
		(
			await db
				.update(subscriptions)
				.set({
					wakeWindowStartedAt: sql`CASE WHEN ${expired} THEN ${now} ELSE ${subscriptions.wakeWindowStartedAt} END`,
					wakeWindowCount: sql`CASE WHEN ${expired} THEN 1 ELSE ${subscriptions.wakeWindowCount} + 1 END`,
				})
				.where(
					and(
						eq(subscriptions.id, id),
						eq(subscriptions.organizationId, organizationId),
						ne(subscriptions.status, "disabled"),
						or(expired, lt(subscriptions.wakeWindowCount, maxWakes)),
					),
				)
				.returning({ id: subscriptions.id })
		).length > 0
	);
}
export async function addProviderEventChannel(
	db: DbQueryClient,
	row: typeof channels.$inferInsert,
) {
	await db.insert(channels).values(row);
}
// A random channel UUID is only an ingress locator; handlers must verify its token hash.
export async function resolveProviderEventChannel(
	db: DbQueryClient,
	id: string,
) {
	return (
		await db.select().from(channels).where(eq(channels.id, id)).limit(1)
	)[0];
}
export async function listProviderEventChannels(
	db: DbQueryClient,
	organizationId: string,
	subscriptionId: string,
) {
	return db
		.select()
		.from(channels)
		.where(
			and(
				eq(channels.organizationId, organizationId),
				eq(channels.subscriptionId, subscriptionId),
				ne(channels.status, "stopped"),
			),
		)
		.orderBy(desc(channels.createdAt))
		.limit(100);
}
export async function updateProviderEventChannel(
	db: DbQueryClient,
	organizationId: string,
	id: string,
	patch: Partial<
		Pick<
			typeof channels.$inferInsert,
			"providerChannelId" | "resourceId" | "status" | "expiresAt"
		>
	>,
) {
	await db
		.update(channels)
		.set(patch)
		.where(
			and(eq(channels.organizationId, organizationId), eq(channels.id, id)),
		);
}
export async function addProviderEventDelivery(
	db: DbQueryClient,
	row: typeof deliveries.$inferInsert,
) {
	return db.insert(deliveries).values(row).onConflictDoNothing().returning();
}
/**
 * Retake an `admitting` delivery whose admission lease expired without a
 * decision (admission threw or the process stopped), so a redelivered event
 * can be admitted instead of being lost as a duplicate.
 */
export async function reclaimProviderEventAdmission(
	db: DbQueryClient,
	id: string,
	organizationId: string,
	now: string,
	until: string,
) {
	return (
		(
			await db
				.update(deliveries)
				.set({ leaseUntil: until })
				.where(
					and(
						eq(deliveries.id, id),
						eq(deliveries.organizationId, organizationId),
						eq(deliveries.status, "admitting"),
						lt(deliveries.leaseUntil, now),
					),
				)
				.returning({ id: deliveries.id })
		).length > 0
	);
}
/** Record the wake-budget decision for a delivery still held under its admission lease. */
export async function settleProviderEventAdmission(
	db: DbQueryClient,
	id: string,
	organizationId: string,
	leaseUntil: string,
	status: "pending" | "discarded",
) {
	return (
		(
			await db
				.update(deliveries)
				.set({ status, leaseUntil: null })
				.where(
					and(
						eq(deliveries.id, id),
						eq(deliveries.organizationId, organizationId),
						eq(deliveries.status, "admitting"),
						eq(deliveries.leaseUntil, leaseUntil),
					),
				)
				.returning({ id: deliveries.id })
		).length > 0
	);
}
/** Read sent receipts by their outbox IDs, without exposing event payloads. */
export async function listSentProviderEventDeliveries(
	db: DbQueryClient,
	organizationId: string,
	deliveryIds: readonly string[],
) {
	const pages = await Promise.all(
		chunkForBoundParams([...deliveryIds], 50).map((ids) =>
			db
				.select({
					subscriptionId: deliveries.subscriptionId,
					sentAt: deliveries.sentAt,
					status: deliveries.status,
				})
				.from(deliveries)
				.where(
					and(
						eq(deliveries.organizationId, organizationId),
						inArray(deliveries.id, ids),
					),
				),
		),
	);
	// Filtering on status in SQL can choose the status index over bounded ID seeks.
	return pages
		.flat()
		.flatMap(({ subscriptionId, sentAt, status }) =>
			status === "sent" && sentAt ? [{ subscriptionId, sentAt }] : [],
		);
}

export async function listPendingProviderEventDeliveries(
	db: DbQueryClient,
	now: string,
) {
	return db
		.select()
		.from(deliveries)
		.where(
			and(
				eq(deliveries.status, "pending"),
				or(isNull(deliveries.leaseUntil), lt(deliveries.leaseUntil, now)),
			),
		)
		.orderBy(asc(deliveries.createdAt), asc(deliveries.id))
		.limit(50);
}

/** Let already queued updates reach the conversation before its terminal wake. */
export async function hasEarlierPendingProviderEventDelivery(
	db: DbQueryClient,
	terminal: Pick<
		typeof deliveries.$inferSelect,
		"id" | "subscriptionId" | "organizationId" | "createdAt"
	>,
	now: string,
) {
	const [earlier] = await db
		.select({ id: deliveries.id })
		.from(deliveries)
		.where(
			and(
				eq(deliveries.organizationId, terminal.organizationId),
				eq(deliveries.subscriptionId, terminal.subscriptionId),
				ne(deliveries.id, terminal.id),
				or(
					lt(deliveries.createdAt, terminal.createdAt),
					and(
						eq(deliveries.createdAt, terminal.createdAt),
						// Queue updates first when a poll records both in the same millisecond.
						or(
							lt(deliveries.id, terminal.id),
							sql`coalesce(${jsonRead(deliveries.payload, ["followFinished"], "boolean")}, false) = false`,
						),
					),
				),
				or(
					eq(deliveries.status, "pending"),
					and(
						eq(deliveries.status, "admitting"),
						gte(deliveries.leaseUntil, now),
					),
				),
			),
		)
		.limit(1);
	return earlier !== undefined;
}
export async function claimProviderEventDelivery(
	db: DbQueryClient,
	id: string,
	organizationId: string,
	now: string,
	until: string,
) {
	return (
		(
			await db
				.update(deliveries)
				.set({ leaseUntil: until, attempts: sql`${deliveries.attempts}+1` })
				.where(
					and(
						eq(deliveries.id, id),
						eq(deliveries.organizationId, organizationId),
						eq(deliveries.status, "pending"),
						or(isNull(deliveries.leaseUntil), lt(deliveries.leaseUntil, now)),
					),
				)
				.returning()
		).length > 0
	);
}
export async function settleProviderEventDelivery(
	db: DbQueryClient,
	id: string,
	organizationId: string,
	leaseUntil: string,
	status: "sent" | "discarded" | "pending",
	now: string,
	retryLeaseUntil?: string,
) {
	return (
		(
			await db
				.update(deliveries)
				.set({
					status,
					leaseUntil: retryLeaseUntil ?? null,
					sentAt: status === "sent" ? now : null,
				})
				.where(
					and(
						eq(deliveries.id, id),
						eq(deliveries.organizationId, organizationId),
						eq(deliveries.status, "pending"),
						eq(deliveries.leaseUntil, leaseUntil),
					),
				)
				.returning({ id: deliveries.id })
		).length > 0
	);
}
// Platform maintenance scans contain no caller-supplied organization selector.
export async function dueProviderEventSubscriptions(
	db: DbQueryClient,
	now: string,
) {
	return db
		.select()
		.from(subscriptions)
		.where(
			and(
				ne(subscriptions.status, "disabled"),
				or(
					lt(subscriptions.nextReconcileAt, now),
					and(
						ne(subscriptions.status, "error"),
						lt(subscriptions.expiresAt, now),
					),
				),
				or(isNull(subscriptions.leaseUntil), lt(subscriptions.leaseUntil, now)),
			),
		)
		.limit(50);
}
export async function claimProviderEventSubscription(
	db: DbQueryClient,
	organizationId: string,
	id: string,
	now: string,
	until: string,
) {
	return (
		(
			await db
				.update(subscriptions)
				.set({ leaseUntil: until })
				.where(
					and(
						eq(subscriptions.id, id),
						eq(subscriptions.organizationId, organizationId),
						ne(subscriptions.status, "disabled"),
						or(
							isNull(subscriptions.leaseUntil),
							lt(subscriptions.leaseUntil, now),
						),
					),
				)
				.returning()
		).length > 0
	);
}

/** Bounded retention: callback capabilities expire; sent outbox records stay 30 days. */
export async function pruneProviderEvents(
	db: DbQueryClient,
	now: string,
	retainAfter: string,
) {
	const channelIds = db
		.select({ id: channels.id })
		.from(channels)
		.where(lt(channels.expiresAt, now))
		.limit(50);
	const deliveryIds = db
		.select({ id: deliveries.id })
		.from(deliveries)
		.where(
			and(
				ne(deliveries.status, "pending"),
				lt(deliveries.createdAt, retainAfter),
			),
		)
		.limit(50);
	const removedChannels = await db
		.delete(channels)
		// bound-params: SQL subquery limit50 selects identifiers without a host parameter list.
		.where(inArray(channels.id, channelIds))
		.returning({ id: channels.id });
	const removedDeliveries = await db
		.delete(deliveries)
		// bound-params: SQL subquery limit50 selects identifiers without a host parameter list.
		.where(inArray(deliveries.id, deliveryIds))
		.returning({ id: deliveries.id });
	return {
		channels: removedChannels.length,
		deliveries: removedDeliveries.length,
	};
}

/**
 * The org's live `mcp_events` subscriptions — the upstream event types its
 * connected apps currently ingest. Consumer-grant filtering happens in the
 * caller; this returns non-disabled rows matching the requested filters.
 */
export async function listMcpProviderEventSubscriptions(
	db: DbQueryClient,
	organizationId: string,
	{
		eventName,
		subscriptionId,
	}: { eventName?: string; subscriptionId?: string } = {},
) {
	return db
		.select({
			id: subscriptions.id,
			providerId: subscriptions.providerId,
			connectionInstanceId: subscriptions.connectionInstanceId,
			resourceKey: subscriptions.resourceKey,
			mcpAppId: subscriptions.mcpAppId,
			connectionScope: subscriptions.connectionScope,
			personalOwnerUserId: subscriptions.personalOwnerUserId,
		})
		.from(subscriptions)
		.where(
			and(
				eq(subscriptions.organizationId, organizationId),
				eq(subscriptions.adapter, "mcp_events"),
				ne(subscriptions.status, "disabled"),
				eventName !== undefined
					? eq(subscriptions.resourceKey, eventName)
					: undefined,
				subscriptionId !== undefined
					? eq(subscriptions.id, subscriptionId)
					: undefined,
			),
		)
		.limit(200);
}

/**
 * Received upstream events, oldest first, after a (createdAt, id) keyset.
 * `subscriptionIds` is the caller's already grant-filtered source set; an
 * empty list short-circuits to no rows. The IN() list is chunked under D1's
 * bound-parameter cap and the pages merge-sorted back into keyset order.
 */
export async function listUpstreamProviderEventDeliveries(
	db: DbQueryClient,
	params: {
		organizationId: string;
		subscriptionIds: readonly string[];
		after: { at: string; id: string } | null;
		limit: number;
	},
) {
	if (params.subscriptionIds.length === 0) return [];
	const pages = await Promise.all(
		chunkForBoundParams([...params.subscriptionIds], 50).map((ids) =>
			db
				.select({
					id: deliveries.id,
					subscriptionId: deliveries.subscriptionId,
					payload: deliveries.payload,
					createdAt: deliveries.createdAt,
				})
				.from(deliveries)
				.where(
					and(
						eq(deliveries.organizationId, params.organizationId),
						inArray(deliveries.subscriptionId, ids),
						ne(deliveries.status, "admitting"),
						params.after
							? sql`(${deliveries.createdAt} > ${params.after.at} OR (${deliveries.createdAt} = ${params.after.at} AND ${deliveries.id} > ${params.after.id}))`
							: undefined,
					),
				)
				.orderBy(asc(deliveries.createdAt), asc(deliveries.id))
				.limit(params.limit),
		),
	);
	return pages
		.flat()
		.sort((a, b) =>
			a.createdAt === b.createdAt
				? a.id < b.id
					? -1
					: a.id > b.id
						? 1
						: 0
				: a.createdAt < b.createdAt
					? -1
					: 1,
		)
		.slice(0, params.limit);
}

/** Newest delivered position, for a fresh poll cursor that skips history. */
export async function getLatestUpstreamProviderEventPosition(
	db: DbQueryClient,
	organizationId: string,
	subscriptionIds: readonly string[],
) {
	if (subscriptionIds.length === 0) return null;
	const pages = await Promise.all(
		chunkForBoundParams([...subscriptionIds], 50).map((ids) =>
			db
				.select({ at: deliveries.createdAt, id: deliveries.id })
				.from(deliveries)
				.where(
					and(
						eq(deliveries.organizationId, organizationId),
						inArray(deliveries.subscriptionId, ids),
						ne(deliveries.status, "admitting"),
					),
				)
				.orderBy(desc(deliveries.createdAt), desc(deliveries.id))
				.limit(1),
		),
	);
	let newest: { at: string; id: string } | null = null;
	for (const [row] of pages) {
		if (
			row &&
			(!newest ||
				row.at > newest.at ||
				(row.at === newest.at && row.id > newest.id))
		)
			newest = row;
	}
	return newest;
}
