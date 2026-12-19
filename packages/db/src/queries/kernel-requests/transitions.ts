import { and, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { coreTable } from "../../core-store/client";
import {
	kernelRequests as d1KernelRequests,
	kernelRequestEvents as d1KernelRequestEvents,
	type KernelRequestRow,
} from "../../schema/kernel-requests";
import { requireNextAction, scoped } from "./request-guards";
import type { TransitionKernelRequestParams } from "./transition-types";

/** CAS and append are one atomic batch. Losing writers cannot append an event. */
export async function transitionKernelRequest(
	db: DbQueryClient,
	p: TransitionKernelRequestParams,
): Promise<KernelRequestRow | undefined> {
	const [updated] = await db.batch(
		buildKernelRequestTransitionStatements(db, p),
	);
	return updated[0];
}

/** Batch independent retry timers while retaining each request's CAS and history. */
export async function transitionKernelRequests(
	db: DbQueryClient,
	requests: TransitionKernelRequestParams[],
) {
	for (let offset = 0; offset < requests.length; offset += 20) {
		const statements = requests
			.slice(offset, offset + 20)
			.flatMap((p) => buildKernelRequestTransitionStatements(db, p));
		await db.batch([statements[0]!, ...statements.slice(1)]);
	}
}

function buildKernelRequestTransitionStatements(
	db: DbQueryClient,
	p: TransitionKernelRequestParams,
) {
	const kernelRequests = coreTable(db, d1KernelRequests);
	const kernelRequestEvents = coreTable(db, d1KernelRequestEvents);
	requireNextAction(p);
	const version = p.expectedVersion + 1;
	return [
		db
			.update(kernelRequests)
			.set({
				version,
				snapshot: p.snapshot,
				nextOwner: p.nextOwner,
				nextAction: p.nextAction,
				nextDueAt: p.nextDueAt,
				lastEventId: p.eventId,
				updatedAt: p.now,
			})
			.where(and(scoped(db, p), eq(kernelRequests.version, p.expectedVersion)))
			.returning(),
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
							scoped(db, p),
							eq(kernelRequests.version, version),
							eq(kernelRequests.lastEventId, p.eventId),
						),
					),
			)
			.onConflictDoNothing({
				target: [kernelRequestEvents.requestId, kernelRequestEvents.version],
			}),
	] as const;
}
