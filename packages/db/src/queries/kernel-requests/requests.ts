import { and, asc, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { getLogStores } from "../../log-stores";
import {
	kernelRequestEvents,
	kernelRequests,
} from "../../schema-pg/tables/kernel";
import { kernelRequestEvents as logEvents } from "../../schema/kernel-requests";
import {
	archiveColumnFilter,
	mergeLogStoreRows,
	readArchivedLogRows,
	readLogStoresAndArchives,
} from "../../utils/log-store";
import { requireNextAction, scoped } from "./request-guards";
import type { KernelRequestScope } from "./transition-types";

export async function getKernelRequest(
	db: DbQueryClient,
	scope: KernelRequestScope,
) {
	return (
		await db.select().from(kernelRequests).where(scoped(scope)).limit(1)
	)[0];
}

/** Caller authorizes the source and supplies its durable id before recording intake. */
export async function receiveKernelRequest(
	db: DbQueryClient,
	row: typeof kernelRequests.$inferInsert,
) {
	requireNextAction(row);
	await db.batch([
		db.insert(kernelRequests).values(row).onConflictDoNothing(),
		db
			.insert(kernelRequestEvents)
			.select(
				db
					.select({
						id: kernelRequests.lastEventId,
						organizationId: kernelRequests.organizationId,
						ownerUserId: kernelRequests.ownerUserId,
						requestId: kernelRequests.id,
						version: kernelRequests.version,
						snapshot: kernelRequests.snapshot,
						createdAt: kernelRequests.updatedAt,
					})
					.from(kernelRequests)
					.where(
						and(scoped(row), eq(kernelRequests.lastEventId, row.lastEventId)),
					),
			)
			.onConflictDoNothing({
				target: [kernelRequestEvents.requestId, kernelRequestEvents.version],
			}),
	]);
	return (
		await db
			.select()
			.from(kernelRequests)
			.where(
				and(
					eq(kernelRequests.organizationId, row.organizationId),
					eq(kernelRequests.ownerUserId, row.ownerUserId),
					eq(kernelRequests.sourceKind, row.sourceKind),
					eq(kernelRequests.sourceId, row.sourceId),
				),
			)
			.limit(1)
	)[0];
}

/** A request's history, oldest first; older events may be in the logs database or its archive. */
export async function listKernelRequestEvents(
	db: DbQueryClient,
	s: KernelRequestScope,
) {
	const main = getLogStores(db)?.main;
	const read = (
		store: DbQueryClient,
		events: typeof kernelRequestEvents | typeof logEvents,
	) => {
		return store
			.select()
			.from(events)
			.where(
				and(
					eq(events.organizationId, s.organizationId),
					eq(events.ownerUserId, s.ownerUserId),
					eq(events.requestId, s.id),
				),
			)
			.orderBy(asc(events.version))
			.limit(100);
	};
	const pages = await readLogStoresAndArchives(
		db,
		(store) => read(store, store === main ? kernelRequestEvents : logEvents),
		{
			readArchive: (source) =>
				readArchivedLogRows<typeof kernelRequestEvents.$inferSelect>(
					source,
					{
						table: "kernel_request_events",
						ownerId: s.organizationId,
						filters: archiveColumnFilter("request_id", s.id),
					},
					(row) => row.ownerUserId === s.ownerUserId,
				),
		},
	);
	if (!pages) return read(db, kernelRequestEvents);
	return mergeLogStoreRows(pages, {
		compare: (a, b) => a.version - b.version,
		limit: 100,
	});
}
