export const WORK_CHANGE_SUBSCRIBE_HEADER = "X-Tedix-Work-Change";
export const WORK_CHANGE_TAG = "work-change";
export const WORK_CHANGE_MESSAGE = "changed";
/** Asks for the recent changes along with the subscription, in the header of the same name. */
export const RECENT_CHANGES_HEADER = "X-Tedix-Recent-Changes";
export const RECENT_CHANGES_KEY = "recent-changes";
/** Long enough to cover a page opening or a stream reconnecting. */
const RECENT_CHANGES_MS = 120_000;
/** A busy organization writes the record at most once in this time per signal. */
const RECORD_STEP_MS = 1_000;

/** When each signal last announced a change; complete from `since` on. */
export type RecentChangesRecord = { since: number; at: Record<string, number> };
/** Milliseconds, so the reader needs no clock in step with this one. */
export type RecentChanges = { coveredMs: number; ages: Record<string, number> };

/** The record with this change added, or null when it already says so. */
export function recordChange(
	record: RecentChangesRecord | undefined,
	signal: string,
	now: number,
): RecentChangesRecord | null {
	if (record && (record.at[signal] ?? 0) >= now) return null;
	const at = Object.fromEntries(
		Object.entries(record?.at ?? {}).filter(
			([, changedAt]) => now - changedAt < RECENT_CHANGES_MS,
		),
	);
	// Rounded up: a change may look newer than it is, never older.
	at[signal] = now + RECORD_STEP_MS;
	return { since: record?.since ?? now, at };
}

export function recentChanges(
	record: RecentChangesRecord,
	now: number,
): RecentChanges {
	return {
		coveredMs: Math.min(RECENT_CHANGES_MS, Math.max(0, now - record.since)),
		ages: Object.fromEntries(
			Object.entries(record.at).map(([signal, at]) => [
				signal,
				Math.max(0, now - at),
			]),
		),
	};
}
