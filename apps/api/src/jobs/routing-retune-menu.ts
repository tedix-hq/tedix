import { percent, type RetuneChange } from "./routing-retune-change";
import { TUNE_DAYS, type ToolStats } from "./routing-retune-stats";

/** A menu entry needs this much history before its record can remove it. */
const MENU_MIN_ATTEMPTS = 10;
/** Below this success rate a measured tool leaves the Clef and runner menus. */
const MENU_SUCCESS_FLOOR = 0.1;
/** Never leave Clef fewer than this many tools. */
export const MENU_MIN_TOOLS = 2;

/**
 * Remove measured losers while retaining protected entries and at least `keep`.
 */
export function pruneMenu(
	entries: readonly string[],
	perTool: ReadonlyMap<string, ToolStats>,
	keep: number,
	changes: RetuneChange[],
	field: string,
	protectedEntries?: ReadonlySet<string>,
) {
	const remaining = [...entries];
	const losers = entries
		.map((entry) => ({ entry, stats: perTool.get(entry) }))
		.filter(
			({ entry, stats }) =>
				!protectedEntries?.has(entry) &&
				stats !== undefined &&
				stats.attempts >= MENU_MIN_ATTEMPTS &&
				stats.successRate < MENU_SUCCESS_FLOOR,
		)
		.sort((a, b) => a.stats!.successRate - b.stats!.successRate);
	for (const { entry, stats } of losers) {
		if (remaining.length <= keep) break;
		remaining.splice(remaining.indexOf(entry), 1);
		changes.push({
			field,
			reason: `removed ${entry}: ${percent(stats!.successRate)} success over ${stats!.attempts} attempts in ${TUNE_DAYS} days`,
		});
	}
	return remaining;
}
