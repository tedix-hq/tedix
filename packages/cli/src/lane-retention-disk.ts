import { existsSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { minFreeDiskBytes } from "./computer-limits";
import { readRetentionConfig, tedixConfigDir } from "./lane-retention-config";
import { diskUsageYielding, StorageBlocks } from "./storage-blocks";

/** Installed packages are saved, and their base copies kept, down to half the free-disk limit. */
export const nearlyFullBytes = () => minFreeDiskBytes() / 2;

export function statfsFreeBytes(path: string): number {
	const stats = statfsSync(path);
	return Number(stats.bavail) * Number(stats.bsize);
}

/** True when available space has crossed the low watermark. */
export async function diskShort(env: NodeJS.ProcessEnv): Promise<boolean> {
	const configDir = tedixConfigDir(env);
	const dispatchers = join(configDir, "dispatchers");
	try {
		return (
			statfsFreeBytes(existsSync(dispatchers) ? dispatchers : configDir) <
			readRetentionConfig().freeDiskLowBytes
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
	return { freeNow, measure, freedSince, reclaim };
}

export type RetentionDisk = ReturnType<typeof retentionDisk>;
