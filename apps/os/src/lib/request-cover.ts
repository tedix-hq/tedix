import type { RequestCover } from "@tedix/api-contract/schemas/work-interaction-queries";
import { formatDateTime } from "@/lib/time";

/** The last day of a cover, which ends at the following midnight. */
export const coverThrough = (until: string) =>
	formatDateTime(Date.parse(until) - 1, { day: "numeric", month: "long" });

/** Who may answer while someone is away, from the reader's side. */
export function requestCoverLine(cover: RequestCover): string {
	const through = coverThrough(cover.until);
	if (cover.covering)
		return cover.stays
			? `Stays with ${cover.awayName}. ${cover.stays}`
			: `Covering for ${cover.awayName} through ${through}. Your answer is saved in your name.`;
	return cover.stays
		? `Stays with you while ${cover.coverName} covers. ${cover.stays}`
		: `${cover.coverName} can also answer this, through ${through}.`;
}

/** Who an answer was given for, when a covering teammate gave it. */
export function coveredForName(metadata: Record<string, unknown>) {
	const covered = metadata.coveredFor;
	return covered &&
		typeof covered === "object" &&
		"name" in covered &&
		typeof covered.name === "string"
		? covered.name
		: null;
}
