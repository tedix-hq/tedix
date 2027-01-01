import type { RequestCover } from "@tedix/api-contract/schemas/work-interaction-queries";
import { formatDateTime } from "@/lib/time";

const HALF_DAY_MS = 12 * 3_600_000;

const day = (at: number) =>
	formatDateTime(at, { day: "numeric", month: "long" });

/**
 * An instant on the last day a cover really covers. A cover ends at a midnight,
 * which in another time zone can fall an hour into the next day; that sliver
 * does not count. A cover ending today still reads as today.
 */
export function coverLastInstant(until: string, now = Date.now()) {
	const end = Date.parse(until);
	return Math.min(Math.max(end - HALF_DAY_MS, now), end - 1);
}

export const coverThrough = (until: string) => day(coverLastInstant(until));

export const coverFrom = (from: string) => day(Date.parse(from));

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
