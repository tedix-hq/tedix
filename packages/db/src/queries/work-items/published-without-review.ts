import { isRecord } from "@tedix/api-contract/utils/is-record";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import { jsonRead } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import type { WorkItem } from "../../schema/work-items";
import { workItems } from "../../schema-pg/core";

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
		commits: [...new Set([...(earlier?.commits ?? []), ...commits])].slice(-50),
		at,
	};
}

/** The commits a Check was opened for; its verdict covers no others. */
const checkedCommits = (version: unknown) =>
	typeof version === "string" && version.startsWith("commits ")
		? (version.match(/[a-f0-9]{40}/g) ?? [])
		: [];

/**
 * The Checks and Fixes of this Work, oldest first. `open` marks the ones a
 * published commit opened by itself: the Work closes only once none is left,
 * whichever of them it waits for now.
 */
export async function publicationSteps(
	db: DbQueryClient,
	original: Pick<WorkItem, "orgId" | "id">,
) {
	const items = workItems;
	const rows = await db
		.select({
			id: items.id,
			disposition: items.disposition,
			createdAt: items.createdAt,
			metadata: items.metadata,
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, original.orgId),
				// The parent has an index; review_of_work_item_id has none.
				eq(items.parentWorkItemId, original.id),
				eq(items.reviewOfWorkItemId, original.id),
				ne(items.disposition, "cancelled"),
				sql`${jsonRead(items.metadata, ["reviewStep"])} IN ('check', 'fix')`,
				sql`${jsonRead(items.metadata, ["reviewMode"])} IS NULL`,
			),
		)
		.orderBy(asc(items.createdAt), asc(items.id));
	return rows.map(({ id, disposition, createdAt, metadata }) => {
		const open =
			disposition === "accepted" &&
			(metadata?.publishedCheck === true ||
				typeof metadata?.sourceCheckWorkItemId === "string");
		return {
			id,
			createdAt,
			open,
			// A Check nobody will finish any more covers nothing.
			commits:
				metadata?.reviewStep === "check" &&
				(open || disposition === "completed")
					? checkedCommits(metadata.reviewVersion)
					: [],
		};
	});
}

/** Holds only while this Check or Fix can still give the Work its answer. */
export const reviewStepIsOpen = (orgId: string, id: string) =>
	sql`EXISTS (SELECT 1 FROM ${workItems}
		WHERE id = ${id} AND org_id = ${orgId} AND disposition = 'accepted')`;
