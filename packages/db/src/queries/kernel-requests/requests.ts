import { and, asc, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	kernelRequests as d1KernelRequests,
	kernelRequestEvents as d1KernelRequestEvents,
} from "../../schema/kernel-requests";
import { mergeLogStoreRows, readLogStores } from "../../utils/log-store";
import { requireNextAction, scoped } from "./request-guards";
import type { KernelRequestScope } from "./transition-types";

export async function getKernelRequest(
	db: DbQueryClient,
	scope: KernelRequestScope,
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	return (
		await db.select().from(kernelRequests).where(scoped(db, scope)).limit(1)
	)[0];
}

/** Caller authorizes the source and supplies its durable id before recording intake. */
export async function receiveKernelRequest(
	db: DbQueryClient,
	row: typeof d1KernelRequests.$inferInsert,
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	const kernelRequestEvents = coreTable(db, d1KernelRequestEvents);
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
						and(
							scoped(db, row),
							eq(kernelRequests.lastEventId, row.lastEventId),
						),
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

/** A request's history, oldest first; older events may be in the logs database. */
export async function listKernelRequestEvents(
	db: DbQueryClient,
	s: KernelRequestScope,
) {
	const read = (store: DbQueryClient) => {
		const kernelRequestEvents = coreTable(store, d1KernelRequestEvents);
		return store
			.select()
			.from(kernelRequestEvents)
			.where(
				and(
					eq(kernelRequestEvents.organizationId, s.organizationId),
					eq(kernelRequestEvents.ownerUserId, s.ownerUserId),
					eq(kernelRequestEvents.requestId, s.id),
				),
			)
			.orderBy(asc(kernelRequestEvents.version))
			.limit(100);
	};
	const pages = await readLogStores(db, read);
	if (!pages) return read(db);
	return mergeLogStoreRows(pages, {
		compare: (a, b) => a.version - b.version,
		limit: 100,
	});
}
