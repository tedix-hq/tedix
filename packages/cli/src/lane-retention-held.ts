import { join } from "node:path";
import { REGENERABLE_DIRECTORIES } from "./lane-retention-config";
import type { HeldRunFolder } from "./lane-retention-report";
import { quickStorage } from "./storage-blocks";

/** How long a pass that missed its target spends measuring what it kept. */
const HELD_MEASURE_MS = 120_000;
/**
 * At most four file calls at once. The supervisor runs at a higher priority
 * than the runners it starts: with every pool thread in this walk it took up
 * to eight cores, and runners stood still for up to 38 s.
 */
const HELD_WALK = { width: 2, statsPerRead: 2 };

/** Fills in the size of each run folder a disk pressure pass kept. Returns true when the sizes are only lower bounds. */
export async function measureHeldFolders(
	kept: { runDir: string; folder: HeldRunFolder }[],
	pressureKept: ReadonlyMap<string, { runsDir: string; name: string }>,
	deadline: number,
) {
	const started = Date.now();
	const byRunsDir = new Map<string, Set<string>>();
	for (const { runsDir, name } of pressureKept.values())
		byRunsDir.set(runsDir, (byRunsDir.get(runsDir) ?? new Set()).add(name));
	/**
	 * Two walks: one that counts regenerable folders without entering them
	 * gives every run folder a floor, then a full walk fills in as much as
	 * the budget allows.
	 */
	const walk = async (unwalked: ReadonlySet<string>, deadline: number) => {
		const sizes = new Map<string, { bytes: number; partial?: boolean }>();
		for (const [runsDir, names] of byRunsDir)
			for (const area of (
				await quickStorage(runsDir, {
					...HELD_WALK,
					unwalked,
					deadline,
					only: names,
				})
			).areas)
				sizes.set(join(runsDir, area.name), area);
		return sizes;
	};
	const floor = await walk(
		REGENERABLE_DIRECTORIES,
		Math.min(deadline, started + HELD_MEASURE_MS / 4),
	);
	const full = await walk(
		new Set(),
		Math.min(deadline, started + HELD_MEASURE_MS),
	);
	let partial = false;
	for (const { runDir, folder } of kept) {
		const base = floor.get(runDir);
		const all = full.get(runDir);
		if (all && !all.partial) {
			folder.bytes = all.bytes;
			if (base && !base.partial)
				folder.regenerableBytes = Math.max(0, all.bytes - base.bytes);
			continue;
		}
		partial = true;
		folder.bytes = Math.max(base?.bytes ?? 0, all?.bytes ?? 0);
	}
	return partial;
}
