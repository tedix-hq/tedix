/**
 * Until this moment a tedi's digest, directives and daily log could quote any
 * chat. What was derived earlier is not used; maintenance builds it again from
 * what every reader of the tedi may see.
 */
export const DERIVED_MEMORY_FROM = Date.parse("2026-12-30T00:00:00Z");

/** A saved daily log from before then; it stays stored and is not read back. */
export function isEarlierDailyLog(path: string): boolean {
	const day = /(?:^|\/)daily\/(\d{4}-\d{2}-\d{2})\.md$/.exec(path)?.[1];
	return Boolean(day && Date.parse(day) < DERIVED_MEMORY_FROM);
}
