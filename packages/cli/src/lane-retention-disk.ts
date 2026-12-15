import { existsSync, statfsSync } from "node:fs";
import { join } from "node:path";
import { tedixConfigDir } from "./lane-retention-config";

/** Disk pressure expiry frees space until this much is free above the floor. */
export const PRESSURE_HEADROOM_BYTES = 50_000_000_000;

export function statfsFreeBytes(path: string): number {
	const stats = statfsSync(path);
	return Number(stats.bavail) * Number(stats.bsize);
}

/** True when free disk is within the pressure headroom of the runner floor. */
export async function diskShort(env: NodeJS.ProcessEnv): Promise<boolean> {
	const { MIN_FREE_DISK_BYTES } = await import("./lane-worktree");
	const configDir = tedixConfigDir(env);
	const dispatchers = join(configDir, "dispatchers");
	try {
		return (
			statfsFreeBytes(existsSync(dispatchers) ? dispatchers : configDir) <
			MIN_FREE_DISK_BYTES + PRESSURE_HEADROOM_BYTES
		);
	} catch {
		return false;
	}
}
