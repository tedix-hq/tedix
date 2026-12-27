import { readFileSync } from "node:fs";
import { join } from "node:path";

export const GIB = 1024 ** 3;
/** A marker this old no longer describes the Mac: nothing is checking it. */
const STALE_MS = 30 * 60_000;

/** The current fseventsd growth, saved by the supervisor. */
export interface FseventsdEpisode {
	pid: number;
	notified: boolean;
	/** Memory at the last alert the owner was shown or should have been. */
	bytes: number;
	alertedAt: number;
	checkedAt: number;
	/** New runs on this Mac are held. */
	held: boolean;
}

export function fseventsdMarker(configDirectory: string): string {
	return join(configDirectory, "supervisor", "fseventsd-alert.json");
}

export function readFseventsdEpisode(
	configDirectory: string,
): FseventsdEpisode | undefined {
	try {
		return JSON.parse(
			readFileSync(fseventsdMarker(configDirectory), "utf8"),
		) as FseventsdEpisode;
	} catch {
		return undefined;
	}
}

function running(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		// fseventsd runs as root, so a live one refuses the signal.
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Why new runs are held for the file event service, if they are. */
export function fseventsdHoldReason(
	configDirectory: string,
	now = Date.now(),
): string | undefined {
	const episode = readFseventsdEpisode(configDirectory);
	// A restart gives fseventsd a new pid, which releases the hold at once.
	if (
		!episode?.held ||
		now - episode.checkedAt > STALE_MS ||
		!running(episode.pid)
	)
		return undefined;
	return `The macOS file event service (fseventsd) needs a restart; new runs are held. Run “sudo killall fseventsd” in Terminal on this Mac`;
}
