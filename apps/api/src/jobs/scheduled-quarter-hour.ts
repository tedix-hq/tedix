import { trackPlatformCronPath } from "./scheduled-cron-path";

export async function dispatchQuarterHourTick(
	env: CloudflareEnv,
	event: ScheduledController,
	fleetEnabled: boolean,
): Promise<void> {
	// No AI: raises one attention item per organization while Work waits and
	// neither an Attempt admission nor a request-tracker action is recent.
	await trackPlatformCronPath(
		env,
		event,
		"dispatcher-health-alarm",
		async () => {
			const { runDispatcherHealthAlarm } =
				await import("./dispatcher-health-alarm");
			return runDispatcherHealthAlarm(env, event.scheduledTime);
		},
	);

	if (env.TEDI_SERVICE) {
		await trackPlatformCronPath(env, event, "support-maintenance", async () => {
			const { maintainSupport } = await import("./support-maintenance");
			return maintainSupport(env);
		});
	}

	if (fleetEnabled && env.TEDI_SERVICE) {
		await trackPlatformCronPath(env, event, "agent-review-triage", async () => {
			const { sweepAgentReviewTriage } = await import("./agent-review-triage");
			return sweepAgentReviewTriage(env, event.scheduledTime);
		});
	}

	if (fleetEnabled) {
		await trackPlatformCronPath(
			env,
			event,
			"billing-and-gateway-cost",
			async () => {
				const { runBillingAndGatewayCostTick } = await import("./billing-cron");
				return runBillingAndGatewayCostTick(env);
			},
		);
		// Reap BEFORE metering, so a lease expired on this tick is billed on
		// the same pass instead of waiting for the next one.
		await trackPlatformCronPath(
			env,
			event,
			"workstation-lease-reaper",
			async () => {
				const { runWorkstationLeaseReaperTick } =
					await import("./workstation-lease-reaper");
				return runWorkstationLeaseReaperTick(env);
			},
		);
		// Rides the billing tick: container time is provider-cost evidence in
		// the same ledger, and a finished lease should not wait a day to be
		// attributable when a runaway workstation is what we want to catch.
		await trackPlatformCronPath(
			env,
			event,
			"workstation-compute-metering",
			async () => {
				const { runWorkstationComputeMeteringTick } =
					await import("./workstation-compute-metering");
				return runWorkstationComputeMeteringTick(env);
			},
		);
	}
}
