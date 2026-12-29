import { trackPlatformCronPath } from "./scheduled-cron-path";
import { runOutputRevisionThinning } from "./scheduled-retention";

export async function dispatchInstallationTick(
	env: CloudflareEnv,
	event: ScheduledController,
	ctx: ExecutionContext,
	fleetEnabled: boolean,
	backgroundPaths: Promise<void>[],
): Promise<void> {
	const minute = new Date(event.scheduledTime).getUTCMinutes();
	const runId = `cron-${event.scheduledTime}`;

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
	await trackPlatformCronPath(
		env,
		event,
		"provider-event-maintenance",
		async () => {
			const { maintainProviderEvents } = await import("./provider-events");
			return maintainProviderEvents(env);
		},
	);

	await trackPlatformCronPath(
		env,
		event,
		"graph-projection-drain",
		async () => {
			const { dispatchGraphProjectionDrains } = await import("./platform-tick");
			return dispatchGraphProjectionDrains(env, event);
		},
	);
	if (env.SKILL_RUNTIME) {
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
	}
	await trackPlatformCronPath(env, event, "app-trigger-dispatch", async () => {
		const { dispatchDueAppTriggersTick } = await import("./platform-tick");
		return dispatchDueAppTriggersTick(env, event);
	});

	await trackPlatformCronPath(env, event, "work-due", async () => {
		const { dispatchWorkDue } = await import("./work-due");
		return dispatchWorkDue(env, event.scheduledTime, (kind, run) =>
			trackPlatformCronPath(env, event, kind, run),
		);
	});
	await trackPlatformCronPath(env, event, "work-proposal-triage", async () => {
		const { runWorkProposalTriage } = await import("./work-proposal-triage");
		return runWorkProposalTriage(env, event.scheduledTime);
	});

	await trackPlatformCronPath(env, event, "audit-delivery", async () => {
		const { drainAuditDeliveryOutbox } =
			await import("@tedix/db/queries/audit-delivery/drain");
		const { coreDb } = await import("@tedix/db/core-store/scope");
		return { delivered: await drainAuditDeliveryOutbox(coreDb(env), env) };
	});
	await trackPlatformCronPath(env, event, "work-maintenance", async () => {
		const { runWorkMaintenanceTick } =
			await import("./work-attempt-lease-sweeper");
		return runWorkMaintenanceTick(env, event.scheduledTime);
	});
	// Looks back six hours, so half an hour between runs loses no Attempt.
	if (minute % 30 < 2) {
		await trackPlatformCronPath(
			env,
			event,
			"expired-attempt-cost",
			async () => {
				const { priceExpiredAttempts } = await import("./expired-attempt-cost");
				return priceExpiredAttempts(env, event.scheduledTime);
			},
		);
	}
	await trackPlatformCronPath(env, event, "owner-tool-queue", async () => {
		const { createContext } = await import("../rpc/context");
		const { runQueuedOwnerToolApprovals } =
			await import("../rpc/routers/kernel/owner-tool-settle");
		return {
			retried: await runQueuedOwnerToolApprovals(
				createContext(new Request("https://api.internal/approval-queue"), env),
			),
		};
	});
	// A failed cleanup is retried after ten minutes at the earliest.
	if (minute % 10 < 2) {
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
	}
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

	// Up to 20 outcome summaries, one by one; later paths need not wait.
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

	if (env.R2_BUCKET) {
		const search = trackPlatformCronPath(
			env,
			event,
			"output-body-search-backfill",
			async () => {
				const { backfillOutputBodySearch } =
					await import("./output-body-search-backfill");
				return backfillOutputBodySearch(env);
			},
		);
		backgroundPaths.push(search);
		ctx.waitUntil(search);
	}

	// Its clean-up is finished; hourly runs only pick up stores added since.
	if (minute < 2) {
		const withholding = trackPlatformCronPath(
			env,
			event,
			"billing-figure-withholding",
			async () => {
				const { withholdSavedBillingFigures } =
					await import("./billing-figure-withholding");
				return withholdSavedBillingFigures(env);
			},
		);
		backgroundPaths.push(withholding);
		ctx.waitUntil(withholding);
	}

	if (fleetEnabled) {
		const settlement = trackPlatformCronPath(
			env,
			event,
			"ended-call-settlement",
			async () => {
				const { settleEndedCalls } = await import("./billing-cron");
				return settleEndedCalls(env);
			},
		);
		backgroundPaths.push(settlement);
		ctx.waitUntil(settlement);
	}

	if (env.TEDI_SERVICE) {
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

	if (minute % 10 < 2 && (env.TEDI_SERVICE || fleetEnabled)) {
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

	if (env.MCP_SERVICE) {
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

	if (minute % 10 < 2) await runOutputRevisionThinning(env, event);

	// Deck sweep: every 15 minutes on the installation tick (not fleet-commercial).
	if (minute % 15 < 2) {
		await trackPlatformCronPath(env, event, "deck-pipeline-sweep", async () => {
			const { sweepDeckPipeline } = await import("./deck-pipeline-sweep");
			return sweepDeckPipeline(env, event.scheduledTime);
		});
	}
}
