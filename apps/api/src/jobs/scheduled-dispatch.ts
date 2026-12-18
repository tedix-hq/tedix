import { fleetAuthorityIsEnabled } from "../lib/fleet-authority";
import { dispatchShadowOrganizations } from "@tedix/db/queries/durable-sqlite/organization-dispatch-shadow-rpc";
import {
	safeErrorClassification,
	safeExceptionTopology,
} from "../lib/safe-log-metadata";
import type { PlatformCronId } from "./platform-cron-catalog";
import { MAINTENANCE_TRIGGER, maintenanceIsDue } from "./staggered-maintenance";

async function trackPlatformCronPath(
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

/**
 * Scheduled event handler for cron-triggered workflows.
 *
 * The existing two-minute installation and quarter-hour billing ticks retain
 * their cadence. Daily, hourly and D1 retention jobs use the odd-minute trigger
 * and distinct slots in staggered-maintenance.ts.
 *
 * Private tenant skills own supplier feeds; the Claude registry is a supplemental
 * official source.
 *
 * This module loads job modules lazily: every fleet-commercial schedule is gated behind
 * `fleetEnabled &&` BEFORE its job module is imported, which is what
 * scheduled-dispatch.test.ts proves against the authority classification.
 */
const dispatchScheduled = async (
	event: ScheduledController,
	env: CloudflareEnv,
	ctx: ExecutionContext,
) => {
	const backgroundPaths: Promise<void>[] = [];
	const hour = new Date(event.scheduledTime).getUTCHours();
	const minute = new Date(event.scheduledTime).getUTCMinutes();
	const cron = event.cron;
	const runId = `cron-${event.scheduledTime}`;
	const fleetEnabled = fleetAuthorityIsEnabled(env);

	console.log(
		`[Scheduled] Cron triggered: cron=${cron}, hour=${hour} UTC, scheduledTime=${new Date(event.scheduledTime).toISOString()}`,
	);

	// Load job modules inside their receipt callbacks so a failed import is
	// recorded against its own path and later paths still run.
	try {
		if (cron === "*/2 * * * *") {
			await trackPlatformCronPath(
				env,
				event,
				"agent-session-event-drain",
				async () => {
					const { dispatchPendingAgentSessionEvents } =
						await import("./agent-session-event-drain");
					return dispatchPendingAgentSessionEvents(env);
				},
			);
		}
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

		if (cron === "*/2 * * * *") {
			await trackPlatformCronPath(
				env,
				event,
				"provider-event-maintenance",
				async () => {
					const { maintainProviderEvents } = await import("./provider-events");
					return maintainProviderEvents(env);
				},
			);
		}

		if (cron === "*/2 * * * *") {
			await trackPlatformCronPath(
				env,
				event,
				"graph-projection-drain",
				async () => {
					const { dispatchGraphProjectionDrains } =
						await import("./platform-tick");
					return dispatchGraphProjectionDrains(env, event);
				},
			);
			await trackPlatformCronPath(
				env,
				event,
				"skill-schedule-dispatch",
				async () => {
					const { dispatchDueSkillSchedulesTick } =
						await import("./platform-tick");
					return dispatchDueSkillSchedulesTick(env, event);
				},
			);
			await trackPlatformCronPath(
				env,
				event,
				"app-trigger-dispatch",
				async () => {
					const { dispatchDueAppTriggersTick } =
						await import("./platform-tick");
					return dispatchDueAppTriggersTick(env, event);
				},
			);
		}

		if (cron === "*/2 * * * *" && env.TEDI_SERVICE) {
			await trackPlatformCronPath(
				env,
				event,
				"always-on-keepalive",
				async () => {
					const { runAlwaysOnKeepalive } = await import("./platform-tick");
					return runAlwaysOnKeepalive(env, ctx);
				},
			);
		}

		if (cron === "*/2 * * * *") {
			await trackPlatformCronPath(env, event, "work-due", async () => {
				const { dispatchWorkDue } = await import("./work-due");
				return dispatchWorkDue(env, event.scheduledTime, (kind, run) =>
					trackPlatformCronPath(env, event, kind, run),
				);
			});
			await trackPlatformCronPath(
				env,
				event,
				"work-proposal-triage",
				async () => {
					const { runWorkProposalTriage } =
						await import("./work-proposal-triage");
					return runWorkProposalTriage(env, event.scheduledTime);
				},
			);
		}

		if (
			fleetEnabled &&
			cron === MAINTENANCE_TRIGGER &&
			dispatchShadowOrganizations(env).length > 0
		) {
			await trackPlatformCronPath(
				env,
				event,
				"work-dispatch-shadow",
				async () => {
					const { runWorkDispatchShadow } =
						await import("./work-dispatch-shadow");
					return runWorkDispatchShadow(env, event.scheduledTime);
				},
			);
		}

		if (cron === "*/2 * * * *") {
			await trackPlatformCronPath(env, event, "audit-delivery", async () => {
				const { drainAuditDeliveryOutbox } =
					await import("@tedix/db/queries/audit-delivery");
				const { coreDb } = await import("@tedix/db/core-store/scope");
				return { delivered: await drainAuditDeliveryOutbox(coreDb(env), env) };
			});
			await trackPlatformCronPath(env, event, "work-maintenance", async () => {
				const { runWorkMaintenanceTick } =
					await import("./work-attempt-lease-sweeper");
				return runWorkMaintenanceTick(env, event.scheduledTime);
			});
			await trackPlatformCronPath(
				env,
				event,
				"expired-attempt-cost",
				async () => {
					const { priceExpiredAttempts } =
						await import("./expired-attempt-cost");
					return priceExpiredAttempts(env, event.scheduledTime);
				},
			);
			await trackPlatformCronPath(env, event, "owner-tool-queue", async () => {
				const { createContext } = await import("../rpc/context");
				const { runQueuedOwnerToolApprovals } =
					await import("../rpc/routers/kernel/owner-tool-settle");
				return {
					retried: await runQueuedOwnerToolApprovals(
						createContext(
							new Request("https://api.internal/approval-queue"),
							env,
						),
					),
				};
			});
			await trackPlatformCronPath(
				env,
				event,
				"orphan-workflow-cleanup",
				async () => {
					const { coreDb } = await import("@tedix/db/core-store/scope");
					const { cleanupOrphanWorkflows } =
						await import("./orphan-workflow-cleanup");
					return cleanupOrphanWorkflows(coreDb(env), env);
				},
			);
			// Remote follow-through keeps its own receipts: a wedged tedi or
			// Durable Object must fail these paths, not the pure-D1 lease reaper.
			await trackPlatformCronPath(
				env,
				event,
				"kernel-request-reconcile",
				async () => {
					const { reconcileDueKernelRequests } =
						await import("./kernel-request-reconcile");
					return reconcileDueKernelRequests(env, event.scheduledTime);
				},
			);
		}

		if (cron === "*/2 * * * *") {
			// Up to a minute of outcome aggregation; later paths need not wait.
			const snapshots = trackPlatformCronPath(
				env,
				event,
				"routing-outcome-snapshots",
				async () => {
					const { coreQueryDb } = await import("@tedix/db/core-store/scope");
					const { refreshRoutingOutcomeSnapshots } =
						await import("../rpc/routers/tool-choice-outcomes");
					return refreshRoutingOutcomeSnapshots(coreQueryDb(env));
				},
			);
			backgroundPaths.push(snapshots);
			ctx.waitUntil(snapshots);
		}

		if (cron === "*/15 * * * *") {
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
		}

		if (cron === "*/2 * * * *" && env.TEDI_SERVICE) {
			// Each tick reads one bounded slice; the checkpoint carries unfinished
			// scope counts to later ticks instead of draining the whole inventory.
			if (minute % 6 < 2) {
				// Recovery has its own receipt and lifetime; it must not hold replay or later paths.
				const recovery = trackPlatformCronPath(
					env,
					event,
					"stall-recovery",
					async () => {
						const { coreDb } = await import("@tedix/db/core-store/scope");
						const { dispatchStallRecovery } = await import("./stall-recovery");
						return {
							resumeRequested: await dispatchStallRecovery(
								coreDb(env),
								env,
								event.scheduledTime,
							),
						};
					},
				);
				backgroundPaths.push(recovery);
				ctx.waitUntil(recovery);
			}
			if (minute % 10 < 2) {
				// Accepted non-coding Work with no executor goes to its steward tedi.
				await trackPlatformCronPath(env, event, "work-routing", async () => {
					const { dispatchWorkRouting } = await import("./work-routing");
					return dispatchWorkRouting(env, event.scheduledTime);
				});
			}
			await trackPlatformCronPath(env, event, "commitment-wakes", async () => {
				const { dispatchCommitmentWakes } = await import("./commitment-wakes");
				return dispatchCommitmentWakes(env, event.scheduledTime);
			});
		}

		if (cron === "*/15 * * * *" && env.TEDI_SERVICE) {
			await trackPlatformCronPath(
				env,
				event,
				"support-maintenance",
				async () => {
					const { maintainSupport } = await import("./support-maintenance");
					return maintainSupport(env);
				},
			);
		}

		if (
			cron === "*/2 * * * *" &&
			minute % 10 < 2 &&
			(env.TEDI_SERVICE || fleetEnabled)
		) {
			await trackPlatformCronPath(
				env,
				event,
				"tedi-memory-reflection",
				async () => {
					const { dispatchTediMemoryReflection } =
						await import("./tedi-memory-reflection");
					return dispatchTediMemoryReflection(env, event.scheduledTime, runId);
				},
			);
		}

		if (cron === "*/2 * * * *" && env.MCP_SERVICE) {
			await trackPlatformCronPath(
				env,
				event,
				"mcp-event-webhook-delivery",
				async () => {
					const { runMcpEventWebhookDelivery } =
						await import("./mcp-event-webhooks");
					return runMcpEventWebhookDelivery(env);
				},
			);
		}

		// Thins editor auto-save revisions out of file history. An operator
		// arms it; unarmed it costs one bucket read and no D1.
		if (cron === "*/2 * * * *") {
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

		// Deck sweep: every 15 minutes on the installation tick (not fleet-commercial).
		if (cron === "*/2 * * * *" && minute % 15 < 2) {
			await trackPlatformCronPath(
				env,
				event,
				"deck-pipeline-sweep",
				async () => {
					const { sweepDeckPipeline } = await import("./deck-pipeline-sweep");
					return sweepDeckPipeline(env, event.scheduledTime);
				},
			);
		}

		if (fleetEnabled && cron === "*/15 * * * *" && env.TEDI_SERVICE) {
			await trackPlatformCronPath(
				env,
				event,
				"agent-review-triage",
				async () => {
					const { sweepAgentReviewTriage } =
						await import("./agent-review-triage");
					return sweepAgentReviewTriage(env, event.scheduledTime);
				},
			);
		}

		if (fleetEnabled && cron === "*/15 * * * *") {
			await trackPlatformCronPath(
				env,
				event,
				"billing-and-gateway-cost",
				async () => {
					const { runBillingAndGatewayCostTick } =
						await import("./billing-cron");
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
						{ createDbQueryClient },
						{ pruneExpiredIdentityRoutingCacheKeys },
					] = await Promise.all([
						import("@tedix/db/query-client"),
						import("@tedix/db/queries/deletion-inventory"),
					]);
					const expired = await pruneExpiredIdentityRoutingCacheKeys(
						createDbQueryClient(env.DB),
						event.scheduledTime,
					);
					return { expired };
				},
			);
		}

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

		if (
			fleetEnabled &&
			maintenanceIsDue("gateway-cost-reconciliation", event)
		) {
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
			await trackPlatformCronPath(
				env,
				event,
				"site-reconciliation",
				async () => {
					const { runSiteReconciliationTick } =
						await import("./site-reconciliation");
					return runSiteReconciliationTick(env);
				},
			);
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

		// Platform-owned per-tenant weekly jobs are retired: a tenant's own cron
		// on its tedi owns the schedule, and the skill's executable workflow
		// self-fetches its export from the tedi's Artifacts repo.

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
			await trackPlatformCronPath(
				env,
				event,
				"cost-anomaly-check",
				async () => {
					const { runCostAnomalyCheck } = await import("./cost-anomaly");
					return runCostAnomalyCheck(env, runId);
				},
			);
		}

		if (maintenanceIsDue("provider-connection-checks", event)) {
			await trackPlatformCronPath(
				env,
				event,
				"provider-connection-checks",
				async () => {
					const { runProviderConnectionChecks } =
						await import("./provider-connection-checks");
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
			await trackPlatformCronPath(
				env,
				event,
				"routing-calibration",
				async () => {
					const { coreQueryDb } = await import("@tedix/db/core-store/scope");
					const { runRoutingCalibration } =
						await import("./routing-calibration");
					return runRoutingCalibration(
						coreQueryDb(env),
						env,
						new Date(event.scheduledTime),
					);
				},
			);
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
					return updateFactoryWeights(
						coreDb(env),
						new Date(event.scheduledTime),
					);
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
					const { runCaptureHealthHeartbeat } =
						await import("./capture-health");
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

		// Project recurring Work: one item per template and month, idempotent.
		if (fleetEnabled && maintenanceIsDue("recurring-work", event)) {
			await trackPlatformCronPath(env, event, "recurring-work", async () => {
				const { fileRecurringWork } = await import("./recurring-work");
				const { coreDb } = await import("@tedix/db/core-store/scope");
				return fileRecurringWork(coreDb(env), new Date(event.scheduledTime));
			});
		}
	} catch (error) {
		console.error(
			`[Scheduled] Cron execution failed: cron=${cron}, scheduledTime=${new Date(event.scheduledTime).toISOString()}`,
			{ exception: safeExceptionTopology(error) },
		);
		throw error; // Re-throw to mark the scheduled event as failed
	} finally {
		// Keep the final batch inside the invocation's db.request ledger.
		await Promise.allSettled(backgroundPaths);
	}
};

export const scheduled: ExportedHandlerScheduledHandler<CloudflareEnv> = async (
	event,
	env,
	ctx,
) => {
	if (event.cron !== "*/2 * * * *") return dispatchScheduled(event, env, ctx);
	const { withPlatformCronReceipts } = await import("./platform-cron-receipts");
	return withPlatformCronReceipts(env, () =>
		dispatchScheduled(event, env, ctx),
	);
};
