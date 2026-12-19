import {
	safeErrorClassification,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";
import type { PlatformCronId } from "./platform-cron-definitions";

// Load each job inside its callback so import failures are recorded on that path.
export async function trackPlatformCronPath(
	env: CloudflareEnv,
	event: ScheduledController,
	scheduleId: PlatformCronId,
	run: () => Promise<Record<string, number> | void>,
): Promise<void> {
	const { runPlatformCronPath } = await import("./platform-cron-receipts");
	try {
		await runPlatformCronPath(env, event, scheduleId, run);
	} catch (error) {
		// A multiplexed Cron Trigger must keep later maintenance paths alive. The
		// path receipt is the failure/retry signal; replaying the whole trigger
		// would duplicate unrelated side effects that already succeeded.
		console.error(
			JSON.stringify({
				event: "platform.cron.path_failed",
				scheduleId,
				exception: safeExceptionTopology(error),
				...safeErrorClassification(error),
			}),
		);
	}
}
