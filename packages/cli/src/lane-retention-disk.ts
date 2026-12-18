import { existsSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { tedixConfigDir } from "./lane-retention-config";
import { diskUsageYielding, StorageBlocks } from "./storage-blocks";

/** Leave space for dozens of new checkouts and macOS's own working space. */
export const MIN_FREE_DISK_BYTES = 50_000_000_000;
/** Expire settled runs until free disk reaches this target. */
export const RETENTION_FREE_DISK_TARGET = MIN_FREE_DISK_BYTES + 50_000_000_000;

export function statfsFreeBytes(path: string): number {
	const stats = statfsSync(path);
	return Number(stats.bavail) * Number(stats.bsize);
}

/** True when free disk is within the pressure headroom of the runner floor. */
export async function diskShort(env: NodeJS.ProcessEnv): Promise<boolean> {
	const configDir = tedixConfigDir(env);
	const dispatchers = join(configDir, "dispatchers");
	try {
		return (
			statfsFreeBytes(existsSync(dispatchers) ? dispatchers : configDir) <
			RETENTION_FREE_DISK_TARGET
		);
	} catch {
		return false;
	}
}

export function retentionDisk(
	configDir: string,
	apply: boolean,
	freeDiskBytes: (path: string) => number,
	deadline: number,
) {
	const blocks = new StorageBlocks(true);
	const dispatchersDir = join(configDir, "dispatchers");
	const probe = existsSync(dispatchersDir) ? dispatchersDir : configDir;
	const freeNow = () => freeDiskBytes(probe);
	// Scans yield to the supervisor. A dry run stops at the deadline and undercounts.
	const measure = async (path: string, skip?: Set<string>) =>
		(await diskUsageYielding(path, blocks, skip, true, deadline)).bytes;
	const freedSince = (before: number) => Math.max(0, freeNow() - before);
	// Measuring the free-space change avoids walking every dependency before deletion.
	const reclaim = async (path: string, remove: () => Promise<unknown>) => {
		if (!apply) return measure(path);
		const before = freeNow();
		await remove();
		return freedSince(before);
	};
	return { blocks, freeNow, measure, freedSince, reclaim };
}

export type RetentionDisk = ReturnType<typeof retentionDisk>;
