import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, asc, eq, sql } from "drizzle-orm";
import { jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import type { WorkItem } from "../../schema/work-items";
import { workItems } from "../../schema-pg/tables/work";

/** Published commits of one Work that no agent reviewed first. */
export type PublishedWithoutReview = {
	tedis: string[];
	commits: string[];
	at: string;
};

export const strings = (value: unknown) =>
	Array.isArray(value)
		? value.filter((entry): entry is string => typeof entry === "string")
		: [];

export function publishedWithoutReview(
	item: Pick<WorkItem, "metadata">,
): PublishedWithoutReview | undefined {
	const marker = item.metadata?.publishedWithoutReview;
	if (!isRecord(marker) || typeof marker.at !== "string") return;
	return {
		tedis: strings(marker.tedis),
		commits: strings(marker.commits),
		at: marker.at,
	};
}

/** The marker after this settlement; earlier commits and tedis stay on it. */
export function markPublishedWithoutReview(
	item: Pick<WorkItem, "metadata">,
	commits: readonly string[],
	tedi: string,
	at: string,
): PublishedWithoutReview {
	const earlier = publishedWithoutReview(item);
	return {
		tedis: [...new Set([...(earlier?.tedis ?? []), tedi])],
		commits: [...new Set([...(earlier?.commits ?? []), ...commits])],
		at,
	};
}

/** The commits a result version names, or none when it is not code. */
export const versionCommits = (version: unknown): string[] =>
	typeof version === "string" && version.startsWith("commits ")
		? (version.match(/[a-f0-9]{40}/g) ?? [])
		: [];

/**
 * The unreviewed commits a Check or Fix answers for. A Check has the commits it
 * was opened for. The Fix of a fault, and the Check of that Fix, also keep the
 * commits of the Check that found the fault, so that their answer counts for
 * the commits the fault is in.
 */
export const coveredCommits = (item: Pick<WorkItem, "metadata">) =>
	strings(item.metadata?.coversPublished);

/**
 * - `open`: it can still give an answer.
 * - `passed`: a Check passed it, or a person closed the Check with a note.
 * - `failed`: a Check found a fault. Its Fix, and then the Check of that Fix,
 *   have the answer.
 * - `ended`: it gave no answer, for example because it was cancelled.
 */
type StepState = "open" | "passed" | "failed" | "ended";

export function reviewStepState(
	item: Pick<WorkItem, "disposition" | "metadata">,
): StepState {
	const { reviewStep, reviewVerdict, reviewCompletionId } = item.metadata ?? {};
	if (item.disposition === "accepted") return "open";
	if (reviewStep !== "check" || item.disposition !== "completed")
		return "ended";
	if (reviewCompletionId) return "passed";
	const verdict = isRecord(reviewVerdict) ? reviewVerdict.verdict : undefined;
	return verdict === "pass"
		? "passed"
		: verdict === "fail"
			? "failed"
			: "ended";
}

/** One Check or Fix that answers for published commits. */
export type PublicationStep = {
	id: string;
	createdAt: string;
	/** When it gave its answer; the one being written now has no time yet. */
	answeredAt: string | null;
	state: StepState;
	commits: string[];
	metadata: WorkItem["metadata"];
};

/** Where each commit stands: the newest answer counts, and an open step wins. */
function standingOf(steps: readonly PublicationStep[]) {
	const standing = new Map<string, Exclude<StepState, "ended">>();
	const inOrder = [...steps].sort((a, b) =>
		(a.answeredAt ?? "9").localeCompare(b.answeredAt ?? "9"),
	);
	for (const { state, commits } of inOrder)
		if (state !== "ended")
			for (const sha of commits)
				if (standing.get(sha) !== "open") standing.set(sha, state);
	return standing;
}

/** The commits of these that no verdict stands for and no open step answers. */
export function commitsWithoutAnswer(
	commits: Iterable<string>,
	steps: readonly PublicationStep[],
): string[] {
	const standing = standingOf(steps);
	return [...new Set(commits)].filter(
		(sha) => !standing.has(sha) || standing.get(sha) === "failed",
	);
}

/**
 * The one record of what the published commits of a Work still need. Every
 * place that hands in, passes, closes or sweeps such Work asks here, so a Check
 * that ended without a verdict is never mistaken for a pass.
 */
export async function publicationLedger(
	db: DbQueryClient,
	original: Pick<WorkItem, "orgId" | "id" | "disposition" | "metadata">,
	/** What the settlement being written makes of one of these steps. */
	settling?: { id: string; state: StepState },
) {
	const items = workItems;
	const rows = await db
		.select({
			id: items.id,
			disposition: items.disposition,
			createdAt: items.createdAt,
			completedAt: items.completedAt,
			metadata: items.metadata,
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, original.orgId),
				// The parent has an index; review_of_work_item_id has none.
				eq(items.parentWorkItemId, original.id),
				eq(items.reviewOfWorkItemId, original.id),
				sql`${jsonRead(items.metadata, ["coversPublished"], "json")} IS NOT NULL`,
			),
		)
		.orderBy(asc(items.createdAt), asc(items.id));
	const steps = rows.map((row): PublicationStep => ({
		id: row.id,
		createdAt: row.createdAt,
		answeredAt: row.completedAt,
		state: settling?.id === row.id ? settling.state : reviewStepState(row),
		commits: coveredCommits(row),
		metadata: row.metadata,
	}));
	// The steps name every commit too, should a metadata edit lose the marker.
	const commits = [
		...new Set([
			...(publishedWithoutReview(original)?.commits ?? []),
			...steps.flatMap((step) => step.commits),
		]),
	];
	const standing = standingOf(steps);
	return {
		steps,
		/** The Work closes only after all of these. */
		open: steps.filter((step) => step.state === "open"),
		/**
		 * These need a new Check. Open Work closes only on a passing verdict for
		 * each commit. Closed Work owes each commit one verdict; a fault opened a
		 * Fix then, and whoever closed the Work decides about that.
		 */
		owed:
			original.disposition === "accepted"
				? commitsWithoutAnswer(commits, steps)
				: commits.filter((sha) => !standing.has(sha)),
	};
}

/** True while the published commits of this Work still need an answer. */
export async function publicationIsUnsettled(
	db: DbQueryClient,
	original: Parameters<typeof publicationLedger>[1],
) {
	const { open, owed } = await publicationLedger(db, original);
	return open.length > 0 || owed.length > 0;
}

/** Holds only while this Check or Fix can still give the Work its answer. */
export const reviewStepIsOpen = (orgId: string, id: string) =>
	sql`EXISTS (SELECT 1 FROM ${workItems}
		WHERE id = ${id} AND org_id = ${orgId} AND disposition = 'accepted')`;
