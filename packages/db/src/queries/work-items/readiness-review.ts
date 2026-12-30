import { anyIds } from "../../core-store/pg-sql";
import { workAttempts, workItems } from "../../schema-pg/tables/work";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { type WorkItem } from "../../schema/work-items";
import {
	CHECK_ANCESTRY_DEPTH_DETAIL,
	checkExceedsLaneAncestryDepth,
} from "./admission-statements";
import { inheritedChildAuthority } from "./child-delegation-authority";
import { ACTIVE_ATTEMPT_STATES } from "./factory-state";
import { WorkControlError } from "./factory-validation";
import { reviewStepState } from "./published-without-review";
import { workNotBefore } from "./readiness-details";
import type { ReadinessFacts } from "./readiness-evaluate";
import { workRunBlockWait } from "./run-block-waits";

export async function currentReviewExecutor(
	db: DbQueryClient,
	item: WorkItem,
	at: string,
) {
	return (await currentReviewExecutors(db, item.orgId, [item], at)).get(
		item.id,
	);
}

/** The executor holding each handed-in item's review, in one read; keyed by item id. */
export async function currentReviewExecutors(
	db: DbQueryClient,
	orgId: string,
	items: readonly WorkItem[],
	at: string,
) {
	const result = new Map<string, string>();
	const reviewed = items.filter(
		(item) => item.reviewWorkItemId && item.disposition === "accepted",
	);
	if (!reviewed.length) return result;
	const attempts = workAttempts;
	const rows = await db
		.select({
			workItemId: attempts.workItemId,
			executorId: attempts.executorId,
			runtimeState: attempts.runtimeState,
		})
		.from(attempts)
		.where(
			and(
				eq(attempts.orgId, orgId),
				anyIds(
					attempts.workItemId,
					reviewed.map((item) => item.reviewWorkItemId!),
				),
				inArray(attempts.runtimeState, ACTIVE_ATTEMPT_STATES),
				sql`${attempts.expiresAt} > ${at}`,
			),
		);
	const activeByCheck = new Map(rows.map((row) => [row.workItemId, row]));
	for (const item of reviewed) {
		const active = activeByCheck.get(item.reviewWorkItemId!);
		// An Attempt still queued after the Check's due time never started, so the
		// Check is open to any other eligible executor again.
		if (
			!active ||
			(active.runtimeState === "queued" &&
				item.reviewDueAt &&
				item.reviewDueAt < at)
		)
			continue;
		result.set(item.id, active.executorId);
	}
	return result;
}

export async function awaitedReviewStep(
	db: DbQueryClient,
	item: WorkItem,
	at: string,
): Promise<ReadinessFacts["reviewStep"]> {
	return (await awaitedReviewSteps(db, item.orgId, [item], at)).get(item.id);
}

/** The Check or Fix each hand-in points to, in one read; keyed by item id. */
export async function awaitedReviewSteps(
	db: DbQueryClient,
	orgId: string,
	candidates: readonly WorkItem[],
	at: string,
) {
	const result = new Map<string, NonNullable<ReadinessFacts["reviewStep"]>>();
	const handedIn = candidates.filter(
		(item) =>
			item.reviewWorkItemId &&
			item.handedInAt &&
			item.disposition === "accepted",
	);
	if (!handedIn.length) return result;
	const items = workItems;
	const steps = await db
		.select({
			id: items.id,
			reviewOfWorkItemId: items.reviewOfWorkItemId,
			disposition: items.disposition,
			metadata: items.metadata,
			startAt: items.startAt,
			wait: workRunBlockWait(db, at).as("run_block_wait"),
			checkDepthBlocked: checkExceedsLaneAncestryDepth(items).as(
				"check_depth_blocked",
			),
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, orgId),
				anyIds(
					items.id,
					handedIn.map((item) => item.reviewWorkItemId!),
				),
			),
		);
	const stepsById = new Map(steps.map((step) => [step.id, step]));
	for (const item of handedIn) {
		const step = stepsById.get(item.reviewWorkItemId!);
		if (step?.reviewOfWorkItemId !== item.id) continue;
		const name = step.metadata?.reviewStep;
		if (name !== "fix" && name !== "check") continue;
		const kind = name === "fix" ? "Fix" : "Check";
		if (step.disposition === "accepted")
			result.set(item.id, {
				id: step.id,
				kind,
				wait: step.checkDepthBlocked
					? CHECK_ANCESTRY_DEPTH_DETAIL
					: (step.wait ?? undefined),
				startAt: step.checkDepthBlocked ? undefined : workNotBefore(step, at),
			});
		else if (reviewStepState(step) === "ended")
			result.set(item.id, { id: step.id, kind, ended: true });
	}
	return result;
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
