import { trackPlatformCronPath } from "./scheduled-cron-path";
import { maintenanceIsDue } from "./staggered-maintenance";

export async function runOutputRevisionThinning(
	env: CloudflareEnv,
	event: ScheduledController,
): Promise<void> {
	// Thins editor auto-save revisions out of file history. An operator
	// arms it; unarmed it costs one bucket read and no D1.
	await trackPlatformCronPath(
		env,
		event,
		"output-revision-thinning",
		async () => {
			const { coreQueryDb } = await import("@tedix/db/core-store/scope");
			const { runOutputRevisionThinningTick } =
				await import("../services/os-output-revision-thinning");
			const result = await runOutputRevisionThinningTick({
				db: coreQueryDb(env),
				runtime: (
					env as unknown as {
						WORKSPACE_RUNTIME?: Parameters<
							typeof runOutputRevisionThinningTick
						>[0]["runtime"];
					}
				).WORKSPACE_RUNTIME,
				bucket: env.R2_BUCKET,
				now: new Date(event.scheduledTime),
				apiUrl: env.API_URL,
			});
			if (result.status !== "off" && result.status !== "waiting")
				console.log(
					JSON.stringify({
						event: "os.output_revision_thinning.tick",
						...result,
					}),
				);
		},
	);
}

export async function runLogAndCacheRetention(
	env: CloudflareEnv,
	event: ScheduledController,
	fleetEnabled: boolean,
): Promise<void> {
	// Bounded log moves run between the quarter-hour billing ticks.
	if (fleetEnabled && maintenanceIsDue("d1-retention", event)) {
		await trackPlatformCronPath(env, event, "d1-retention", async () => {
			const { runD1RetentionTick } = await import("./d1-retention");
			return runD1RetentionTick(env, event);
		});
	}

	if (
		maintenanceIsDue("identity-routing-cache-expiry", event) &&
		env.IDENTITY_ROUTING_KV
	) {
		await trackPlatformCronPath(
			env,
			event,
			"identity-routing-cache-expiry",
			async () => {
				const [
					{ withDeletionLedger },
					{ pruneExpiredIdentityRoutingCacheKeys },
				] = await Promise.all([
					import("@tedix/db/core-store/deletion-ledger"),
					import("@tedix/db/queries/deletion-inventory/identity-routing-cache-keys"),
				]);
				const expired = await withDeletionLedger(env, (ledger) =>
					pruneExpiredIdentityRoutingCacheKeys(ledger, event.scheduledTime),
				);
				return { expired };
			},
		);
	}
}

export async function runOutputAssetGc(
	env: CloudflareEnv,
	event: ScheduledController,
	fleetEnabled: boolean,
): Promise<void> {
	if (fleetEnabled && maintenanceIsDue("output-asset-gc", event)) {
		await trackPlatformCronPath(env, event, "output-asset-gc", async () => {
			const { coreDb } = await import("@tedix/db/core-store/scope");
			const { sweepDeletedOrganizationOutputAssets } =
				await import("../services/os-output-asset-gc");
			return {
				assetsRemoved: await sweepDeletedOrganizationOutputAssets({
					db: coreDb(env),
					bucket: env.R2_BUCKET,
				}),
			};
		});
	}
}
