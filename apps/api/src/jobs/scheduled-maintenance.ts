import { trackPlatformCronPath } from "./scheduled-cron-path";
import {
	runLogAndCacheRetention,
	runOutputAssetGc,
} from "./scheduled-retention";
import { maintenanceIsDue } from "./staggered-maintenance";

export async function dispatchStaggeredMaintenance(
	env: CloudflareEnv,
	event: ScheduledController,
	fleetEnabled: boolean,
): Promise<void> {
	const runId = `cron-${event.scheduledTime}`;

	if (maintenanceIsDue("decision-outcome-labeller", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"decision-outcome-labeller",
			async () => {
				const { runDecisionOutcomeLabeller } =
					await import("./decision-outcome-labeller");
				return runDecisionOutcomeLabeller(env, event.scheduledTime);
			},
		);
	}

	await runLogAndCacheRetention(env, event, fleetEnabled);

	if (
		fleetEnabled &&
		maintenanceIsDue("tedi-mcp-access-health", event) &&
		env.TEDI_MCP_ACCESS_HEALTH_WORKFLOW
	) {
		await trackPlatformCronPath(
			env,
			event,
			"tedi-mcp-access-health",
			async () => {
				const { queueTediMcpAccessHealthWorkflow } =
					await import("./tedi-mcp-access-health");
				await queueTediMcpAccessHealthWorkflow(env);
			},
		);
	}

	if (fleetEnabled && maintenanceIsDue("site-versions", event)) {
		await trackPlatformCronPath(env, event, "site-versions", async () => {
			const { runSiteVersionCheckTick } = await import("./site-versions");
			return runSiteVersionCheckTick(env);
		});
	}

	if (fleetEnabled && maintenanceIsDue("cms-template-upstream", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"cms-template-upstream",
			async () => {
				const { runCmsTemplateUpstreamCheckTick } =
					await import("./cms-template-upstream");
				return runCmsTemplateUpstreamCheckTick(env);
			},
		);
	}

	if (
		fleetEnabled &&
		maintenanceIsDue("daily-billing-and-catalog-maintenance", event)
	) {
		await trackPlatformCronPath(
			env,
			event,
			"daily-billing-and-catalog-maintenance",
			async () => {
				const { runDailyBillingAndCatalogMaintenance } =
					await import("./daily-billing-and-catalog-maintenance");
				return runDailyBillingAndCatalogMaintenance(env, runId);
			},
		);
	}

	if (fleetEnabled && maintenanceIsDue("cloudflare-billable-usage", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"cloudflare-billable-usage",
			async () => {
				const { runCloudflareBillableUsageTick } =
					await import("./cloudflare-billable-usage");
				return runCloudflareBillableUsageTick(env);
			},
		);
	}

	if (fleetEnabled && maintenanceIsDue("gateway-cost-reconciliation", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"gateway-cost-reconciliation",
			async () => {
				const { runGatewayCostReconciliationTick } =
					await import("./gateway-cost-reconciliation");
				return runGatewayCostReconciliationTick(env, event.scheduledTime);
			},
		);
	}

	await runOutputAssetGc(env, event, fleetEnabled);

	if (fleetEnabled && maintenanceIsDue("tedi-access-key-rotation", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"tedi-access-key-rotation",
			async () => {
				const { runTediAccessKeyRotationTick } =
					await import("./tedi-access-key-rotation");
				return runTediAccessKeyRotationTick(env, runId);
			},
		);
	}

	if (fleetEnabled && maintenanceIsDue("mcp-scan", event)) {
		await trackPlatformCronPath(env, event, "mcp-scan", async () => {
			const { runMcpScan } = await import("./catalog-scan-cron");
			return runMcpScan(env, runId);
		});
	}

	if (fleetEnabled && maintenanceIsDue("site-reconciliation", event)) {
		await trackPlatformCronPath(env, event, "site-reconciliation", async () => {
			const { runSiteReconciliationTick } =
				await import("./site-reconciliation");
			return runSiteReconciliationTick(env);
		});
	}

	if (fleetEnabled && maintenanceIsDue("tool-test-and-quality", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"tool-test-and-quality",
			async () => {
				const { runToolTestAndQualityScores } =
					await import("./catalog-scan-cron");
				return runToolTestAndQualityScores(env, runId);
			},
		);
	}

	if (fleetEnabled && maintenanceIsDue("platform-health-digest", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"platform-health-digest",
			async () => {
				const { runPlatformHealthDigestTick } =
					await import("./platform-health-digest");
				return runPlatformHealthDigestTick(env, event, runId);
			},
		);
	}

	if (fleetEnabled && maintenanceIsDue("cost-anomaly-check", event)) {
		await trackPlatformCronPath(env, event, "cost-anomaly-check", async () => {
			const { runCostAnomalyCheck } = await import("./cost-anomaly");
			return runCostAnomalyCheck(env, runId);
		});
	}

	if (maintenanceIsDue("provider-connection-checks", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"provider-connection-checks",
			async () => {
				const [
					{ runProviderConnectionChecks },
					{ recordSharedConnections },
					{ checkPersonalConnections },
				] = await Promise.all([
					import("./provider-connection-checks"),
					import("./shared-connection-records"),
					import("./personal-connection-checks"),
				]);
				await recordSharedConnections(env);
				await checkPersonalConnections(env, event.scheduledTime);
				return runProviderConnectionChecks(env, event.scheduledTime);
			},
		);
	}

	if (maintenanceIsDue("models-dev-sync", event)) {
		await trackPlatformCronPath(env, event, "models-dev-sync", async () => {
			const { runModelsDevSync } = await import("./models-dev-sync");
			return runModelsDevSync(env);
		});
	}

	if (maintenanceIsDue("content-sync", event)) {
		await trackPlatformCronPath(env, event, "content-sync", async () => {
			const { runContentSync } = await import("./catalog-scan-cron");
			return runContentSync(env, runId);
		});
	}

	if (maintenanceIsDue("routing-retune", event)) {
		await trackPlatformCronPath(env, event, "routing-retune", async () => {
			const { coreQueryDb } = await import("@tedix/db/core-store/scope");
			const { retuneOrgRouting } = await import("./routing-retune");
			return retuneOrgRouting(
				coreQueryDb(env),
				env,
				new Date(event.scheduledTime),
			);
		});
	}

	if (fleetEnabled && maintenanceIsDue("provider-credit-refresh", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"provider-credit-refresh",
			async () => {
				const { coreDb } = await import("@tedix/db/core-store/scope");
				const { refreshProviderCreditBalances } =
					await import("./provider-credit-refresh");
				return refreshProviderCreditBalances(
					coreDb(env),
					env,
					new Date(event.scheduledTime),
				);
			},
		);
	}

	if (fleetEnabled && maintenanceIsDue("routing-calibration", event)) {
		await trackPlatformCronPath(env, event, "routing-calibration", async () => {
			const { coreQueryDb } = await import("@tedix/db/core-store/scope");
			const { runRoutingCalibration } = await import("./routing-calibration");
			return runRoutingCalibration(
				coreQueryDb(env),
				env,
				new Date(event.scheduledTime),
			);
		});
	}

	if (maintenanceIsDue("factory-weight-update", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"factory-weight-update",
			async () => {
				const { coreDb } = await import("@tedix/db/core-store/scope");
				const { updateFactoryWeights } =
					await import("./factory-weight-update");
				return updateFactoryWeights(coreDb(env), new Date(event.scheduledTime));
			},
		);
	}

	// Daily decision-capture heartbeat. Fleet-gated only for the platform
	// killswitch (disabled mode does no scheduled DB work).
	if (fleetEnabled && maintenanceIsDue("capture-health-heartbeat", event)) {
		await trackPlatformCronPath(
			env,
			event,
			"capture-health-heartbeat",
			async () => {
				const { runCaptureHealthHeartbeat } = await import("./capture-health");
				return runCaptureHealthHeartbeat(env, event.scheduledTime);
			},
		);
	}

	// Hourly: external-agent MCP clients accrue for every tenant with coding
	// agents, and expired-token orphans must drain far faster than they mint.
	// Gated on fleet-enabled only to honor the platform killswitch (disabled
	// mode does no scheduled DB work); production runs co-located, so this
	// runs there. No-op when Descope management creds are absent.
	if (
		fleetEnabled &&
		maintenanceIsDue("external-agent-mcp-client-reaper", event)
	) {
		await trackPlatformCronPath(
			env,
			event,
			"external-agent-mcp-client-reaper",
			async () => {
				const { runExternalAgentMcpClientReaperTick } =
					await import("./external-agent-mcp-client-reaper");
				return runExternalAgentMcpClientReaperTick(env, runId);
			},
		);
	}

	// Repeating tasks: within ten minutes of midnight in every time zone, which
	// starts on a full, half or quarter hour. Then tedis start on theirs.
	if (maintenanceIsDue("repeating-tasks", event)) {
		await trackPlatformCronPath(env, event, "repeating-tasks", async () => {
			const { continueRepeatingTasks } =
				await import("@tedix/db/queries/work-items/repeating-tasks");
			const { coreDb } = await import("@tedix/db/core-store/scope");
			const { startRepeatingTediTasks } =
				await import("./repeating-tedi-tasks");
			const now = new Date(event.scheduledTime);
			const db = coreDb(env);
			return {
				...(await continueRepeatingTasks(db, now)),
				...(await startRepeatingTediTasks(env, db, now)),
			};
		});
	}

	// Project recurring Work: one item per template and month, idempotent.
	if (maintenanceIsDue("recurring-work", event)) {
		await trackPlatformCronPath(env, event, "recurring-work", async () => {
			const { fileRecurringWork } = await import("./recurring-work");
			const { coreDb } = await import("@tedix/db/core-store/scope");
			return fileRecurringWork(coreDb(env), new Date(event.scheduledTime));
		});
	}
}
