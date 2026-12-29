import { expect, it } from "vite-plus/test";
import {
	recentChanges,
	type RecentChangesRecord,
	recordChange,
} from "./work-change-protocol";

it("never calls a change older than it is, and drops what it no longer covers", () => {
	const start = 1_000_000;
	let record: RecentChangesRecord | undefined;
	let writes = 0;
	const announce = (signal: string, now: number) => {
		const next = recordChange(record, signal, now);
		if (!next) return;
		record = next;
		writes++;
	};
	announce("runs", start);
	for (let ms = 5_000; ms <= 5_900; ms += 100) announce("changed", start + ms);
	expect(writes).toBe(2);
	const soon = recentChanges(record!, start + 7_000);
	expect(soon.coveredMs).toBe(7_000);
	expect(soon.ages.changed).toBeLessThanOrEqual(1_100);
	announce("changed", start + 200_000);
	const later = recentChanges(record!, start + 200_000);
	expect(later).toEqual({ coveredMs: 120_000, ages: { changed: 0 } });
});
