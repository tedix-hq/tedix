import { and, eq, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import {
	type WorkItem,
	workItems as d1WorkItems,
} from "../../schema/work-items";
import { inheritedChildAuthority } from "./child-delegation-authority";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";
import { WorkControlError } from "./factory-validation";
import type { ReadinessFacts } from "./readiness-evaluate";
import { workRunBlockWait } from "./run-block-waits";

export async function currentReviewExecutor(
	db: DbQueryClient,
	item: WorkItem,
	at: string,
) {
	if (!item.reviewWorkItemId || item.disposition !== "accepted") return;
	const attempts = coreTable(db, d1WorkAttempts);
	const [active] = await db
		.select({
			executorId: attempts.executorId,
			runtimeState: attempts.runtimeState,
		})
		.from(attempts)
		.where(
			and(
				eq(attempts.orgId, item.orgId),
				eq(attempts.workItemId, item.reviewWorkItemId),
				inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				sql`${attempts.expiresAt} > ${at}`,
			),
		)
		.limit(1);
	// An Attempt still queued after the Check's due time never started, so the
	// Check is open to any other eligible executor again.
	if (
		active?.runtimeState === "queued" &&
		item.reviewDueAt &&
		item.reviewDueAt < at
	)
		return;
	return active?.executorId;
}

export async function openWorkCheck(
	db: DbQueryClient,
	item: WorkItem,
	at: string,
): Promise<ReadinessFacts["openCheck"]> {
	if (
		!item.reviewWorkItemId ||
		!item.handedInAt ||
		item.disposition !== "accepted"
	)
		return;
	const items = coreTable(db, d1WorkItems);
	const [check] = await db
		.select({
			id: items.id,
			wait: workRunBlockWait(db, at).as("run_block_wait"),
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, item.orgId),
				eq(items.id, item.reviewWorkItemId),
				eq(items.reviewOfWorkItemId, item.id),
				eq(items.disposition, "accepted"),
				sql`${jsonRead(db, items.metadata, ["reviewStep"])} = 'check'`,
			),
		)
		.limit(1);
	return check ? { id: check.id, wait: check.wait ?? undefined } : undefined;
}

export async function readinessInheritedAuthority(
	db: DbQueryClient,
	item: WorkItem,
	now: string,
) {
	try {
		return await inheritedChildAuthority(db, item, undefined, now);
	} catch (error) {
		if (!(error instanceof WorkControlError)) throw error;
		return false;
	}
}
