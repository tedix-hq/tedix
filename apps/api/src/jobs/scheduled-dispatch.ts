import {
	fleetAuthorityIsEnabled,
	fleetAuthorityModeIssue,
} from "../lib/fleet-authority";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { dispatchInstallationTick } from "./scheduled-installation";
import { dispatchStaggeredMaintenance } from "./scheduled-maintenance";
import { dispatchQuarterHourTick } from "./scheduled-quarter-hour";
import { MAINTENANCE_TRIGGER } from "./staggered-maintenance";

const INSTALLATION_TRIGGER = "*/2 * * * *";
const QUARTER_HOUR_TRIGGER = "*/15 * * * *";

async function dispatchScheduled(
	event: ScheduledController,
	env: CloudflareEnv,
	ctx: ExecutionContext,
): Promise<void> {
	const backgroundPaths: Promise<void>[] = [];
	const scheduledAt = new Date(event.scheduledTime);
	const cron = event.cron;
	const modeIssue = fleetAuthorityModeIssue(env);
	if (modeIssue) console.error(`[Scheduled] ${modeIssue.message}`);
	const fleetEnabled = fleetAuthorityIsEnabled(env);

	console.log(
		`[Scheduled] Cron triggered: cron=${cron}, hour=${scheduledAt.getUTCHours()} UTC, scheduledTime=${scheduledAt.toISOString()}`,
	);

	try {
		switch (cron) {
			case INSTALLATION_TRIGGER:
				await dispatchInstallationTick(
					env,
					event,
					ctx,
					fleetEnabled,
					backgroundPaths,
				);
				break;
			case QUARTER_HOUR_TRIGGER:
				await dispatchQuarterHourTick(env, event, fleetEnabled);
				break;
			case MAINTENANCE_TRIGGER:
				await dispatchStaggeredMaintenance(env, event, fleetEnabled);
				break;
		}
	} catch (error) {
		console.error(
			`[Scheduled] Cron execution failed: cron=${cron}, scheduledTime=${scheduledAt.toISOString()}`,
			{ exception: safeExceptionTopology(error) },
		);
		throw error;
	} finally {
		// Keep the final batch inside the invocation's db.request ledger.
		await Promise.allSettled(backgroundPaths);
	}
}

export const scheduled: ExportedHandlerScheduledHandler<CloudflareEnv> = async (
	event,
	env,
	ctx,
) => {
	if (event.cron !== INSTALLATION_TRIGGER)
		return dispatchScheduled(event, env, ctx);
	const { withPlatformCronReceipts } = await import("./platform-cron-receipts");
	return withPlatformCronReceipts(env, () =>
		dispatchScheduled(event, env, ctx),
	);
};
