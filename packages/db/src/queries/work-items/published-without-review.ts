import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { WorkItem } from "../../schema/work-items";

/** Published commits of one Work that no agent reviewed first. */
export type PublishedWithoutReview = {
	tedis: string[];
	commits: string[];
	at: string;
	/**
	 * The Check opened when the last of these commits was published, because no
	 * hand-in opened one. A later hand-in of the same commits waits for it.
	 */
	checkId?: string;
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
		...(typeof marker.checkId === "string" ? { checkId: marker.checkId } : {}),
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
		...(earlier?.checkId ? { checkId: earlier.checkId } : {}),
	};
}
