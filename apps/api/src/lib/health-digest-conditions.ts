/**
 * Platform-health detectors: pipeline, cron, MCP scan and graph projection
 * darkness. Each probe is fail-soft so one broken probe never suppresses the
 * others.
 */

import type { DbClient } from "@tedix/db/client";
import { billingSettlementHealthConditions } from "./health-digest-billing-conditions";
import {
	graphProjectionConsumerHealthConditions,
	mcpScanOperationalConditions,
} from "./health-digest-scan-graph-conditions";
import {
	type HealthCondition,
	stalenessBucketRank,
} from "./health-digest-state";
import { safeExceptionTopology } from "./safe-log-metadata";

/** Collect every currently-firing health condition. */
export async function collectHealthConditions(
	db: DbClient,
	nowMs: number,
	options: {
		/** Projection consumers are probed only when the graph database is configured. */
		graphProjectionConfigured?: boolean;
	} = {},
): Promise<HealthCondition[]> {
	const conditions: HealthCondition[] = [];

	// 1. Cost-ledger ingestion darkness (P1) — row freshness, never dollars.
	try {
		const { getCostLedgerFreshness } =
			await import("@tedix/db/queries/tedi-usage-spend");
		const freshness = await getCostLedgerFreshness(db, nowMs);
		if (freshness.count30d > 0) {
			const snapshotMs = Date.parse(freshness.maxSnapshotAt ?? "");
			const hoursStale = (nowMs - snapshotMs) / 3_600_000;
			const validTimestamp = Number.isFinite(snapshotMs);
			if (!validTimestamp || hoursStale > 6) {
				conditions.push({
					key: "cost-ledger-dark",
					severity: "P1",
					bucketRank: validTimestamp ? stalenessBucketRank(hoursStale) : 1,
					detail: validTimestamp
						? `cost ledger ingestion dark ${Math.round(hoursStale * 10) / 10}h (last row ${freshness.maxSnapshotAt}; ${freshness.count24h} rows/24h, ${freshness.count30d}/30d)`
						: "cost ledger ingestion: invalid timestamp for the latest row; freshness cannot be assessed",
				});
			}
		}
	} catch (err) {
		console.warn("[health-digest] cost-ledger freshness check failed", {
			exception: safeExceptionTopology(err),
		});
	}

	// 1b. Workstation lease reclamation darkness (P2). Counts leases the reaper
	// should already have expired: a non-zero backlog means reclamation stopped,
	// which silently strands container cost as unattributable and leaks leases.
	// Freshness of a pipeline, never dollars — same shape as the cost ledger
	// check above.
	try {
		const { WORKSTATION_LEASE_IDLE_EXPIRY_HOURS, countStaleWorkstationLeases } =
			await import("@tedix/db/queries/workstation-readiness");
		// One full idle window of slack past the threshold, so a lease that only
		// just aged out does not page before the next tick can claim it.
		const graceHours = WORKSTATION_LEASE_IDLE_EXPIRY_HOURS * 2;
		const backlog = await countStaleWorkstationLeases(
			db,
			new Date(nowMs - graceHours * 60 * 60 * 1_000).toISOString(),
		);
		if (backlog.stale > 0) {
			const oldestMs = Date.parse(backlog.oldestUpdatedAt ?? "");
			const validTimestamp = Number.isFinite(oldestMs);
			const oldestHours =
				Math.round(((nowMs - oldestMs) / 3_600_000) * 10) / 10;
			const oldestDetail = validTimestamp
				? `oldest ${oldestHours}h, last alive ${backlog.oldestUpdatedAt}`
				: "invalid timestamp for the oldest lease";
			conditions.push({
				bucketRank: validTimestamp ? stalenessBucketRank(oldestHours) : 1,
				detail: `workstation lease reclamation dark: ${backlog.stale} lease(s) idle past ${graceHours}h unreaped (${oldestDetail})`,
				key: "workstation-lease-reclamation-dark",
				severity: "P2",
			});
		}
	} catch (err) {
		console.warn("[health-digest] workstation lease backlog check failed", {
			exception: safeExceptionTopology(err),
		});
	}

	// 2. Billing settlement darkness (P1) and current attribution quarantine (P2).
	try {
		const { getBillingSettlementHealth } =
			await import("@tedix/db/queries/billing/health");
		// Eight days reaches past the last staleness bucket (168 h).
		const health = await getBillingSettlementHealth(
			db,
			new Date(nowMs - 24 * 60 * 60 * 1_000).toISOString(),
			new Date(nowMs - 8 * 24 * 60 * 60 * 1_000).toISOString(),
		);
		conditions.push(...billingSettlementHealthConditions(health, nowMs));
	} catch (err) {
		console.warn("[health-digest] billing settlement check failed", {
			exception: safeExceptionTopology(err),
		});
	}

	// 3. Cron darkness (P2) — dark cognitive crons, minus budget-suppressed.
	try {
		const { findDarkCognitiveCrons } =
			await import("@tedix/db/queries/flywheel/cron-darkness");
		const { getGovernedLearningScheduleStates } =
			await import("@tedix/db/queries/flywheel/cron-executions");
		const darkCrons = await findDarkCognitiveCrons(db, { now: nowMs });
		if (darkCrons.length > 0) {
			// A cron the S5 homeostat intentionally throttled reads as dark but is
			// working as designed — subtract any actively budget-suppressed cron.
			const byTedi = new Map<string, typeof darkCrons>();
			for (const c of darkCrons) {
				const list = byTedi.get(c.tediId) ?? [];
				list.push(c);
				byTedi.set(c.tediId, list);
			}
			const suppressed = new Set<string>();
			for (const [tediId, crons] of byTedi) {
				try {
					const states = await getGovernedLearningScheduleStates(db, {
						tediId,
						orgId: crons[0]!.orgId,
					});
					for (const s of states) {
						const active = Boolean(
							s.lastBudgetResetAt &&
							new Date(s.lastBudgetResetAt).getTime() > nowMs,
						);
						if (active) suppressed.add(`${tediId}:${s.cronName}`);
					}
				} catch (stateErr) {
					console.warn("[health-digest] budget-state check failed", {
						tediId,
						exception: safeExceptionTopology(stateErr),
					});
				}
			}
			for (const c of darkCrons) {
				if (suppressed.has(`${c.tediId}:${c.cronName}`)) continue;
				const label = c.tediSlug ?? c.tediId;
				conditions.push({
					key: `cron-dark:${c.tediId}:${c.cronName}`,
					severity: "P2",
					bucketRank: 0,
					detail: `cognitive cron dark: ${label}/${c.cronName} — ${c.hoursSinceLastExecution}h since last stamp (every ${c.expectedIntervalHours}h)`,
				});
			}
		}
	} catch (err) {
		console.warn("[health-digest] cron-darkness check failed", {
			exception: safeExceptionTopology(err),
		});
	}

	// 3. Cron RUN-FAILED (P2) — a cron that fires on schedule but settles failure
	//    reads as healthy to the darkness check (which only inspects freshness).
	//    Reuse the SAME fleet rows for the failure filter and the dark set so a
	//    cron that is both overdue AND failed lists once (dark supersedes).
	try {
		const { findDarkCognitiveCronsFromLedger } =
			await import("@tedix/db/queries/flywheel/cron-darkness");
		const { getEnabledGovernedLearningCronNamesByTedi } =
			await import("@tedix/db/queries/flywheel/cron-darkness-governance");
		const { getFleetLatestCronExecutions } =
			await import("@tedix/db/queries/flywheel/cron-darkness-ledger");
		const rows = await getFleetLatestCronExecutions(db);
		const enabledByTedi = await getEnabledGovernedLearningCronNamesByTedi(
			db,
			rows,
		);
		const darkSet = new Set(
			findDarkCognitiveCronsFromLedger(rows, nowMs, enabledByTedi).map(
				(c) => `${c.tediId}:${c.cronName}`,
			),
		);
		for (const row of rows) {
			if (row.status !== "failure") continue;
			if (!enabledByTedi.get(row.tediId)?.has(row.cronName)) continue;
			if (darkSet.has(`${row.tediId}:${row.cronName}`)) continue;
			const label = row.tediSlug ?? row.tediId;
			conditions.push({
				key: `cron-failed:${row.tediId}:${row.cronName}`,
				severity: "P2",
				bucketRank: 0,
				detail: `cognitive cron failed: ${label}/${row.cronName} (${row.mechanism ?? "cron"}) — latest stamp ${row.startedAt} settled failure`,
			});
		}
	} catch (err) {
		console.warn("[health-digest] cron-failed check failed", {
			exception: safeExceptionTopology(err),
		});
	}

	// 4. Runtime/cognition ledger darkness (P1) — tedi_runtime_events is the
	//    canonical, busiest write plane (every turn/tool-call/run/skill). If it
	//    stops emitting fleet-wide, the whole observability + learning stack goes
	//    dark and nothing else here would catch it. Row freshness, not dollars.
	try {
		const { getRuntimeLedgerFreshness } =
			await import("@tedix/db/queries/tedi-usage-spend");
		const rt = await getRuntimeLedgerFreshness(db, nowMs);
		// count7d floor guards a trivially-seeded/empty deployment from paging.
		if (rt.count7d > 100) {
			const createdMs = Date.parse(rt.maxCreatedAt ?? "");
			const hoursStale = (nowMs - createdMs) / 3_600_000;
			const validTimestamp = Number.isFinite(createdMs);
			if (!validTimestamp || hoursStale > 6) {
				conditions.push({
					key: "runtime-ledger-dark",
					severity: "P1",
					bucketRank: validTimestamp ? stalenessBucketRank(hoursStale) : 1,
					detail: validTimestamp
						? `runtime/cognition ledger dark ${Math.round(hoursStale * 10) / 10}h (last event ${rt.maxCreatedAt}; ${rt.count1h}/1h, ${rt.count24h}/24h, ${rt.count7d}/7d)`
						: "runtime/cognition ledger: invalid timestamp for the latest event; freshness cannot be assessed",
				});
			}
		}
	} catch (err) {
		console.warn("[health-digest] runtime-ledger freshness check failed", {
			exception: safeExceptionTopology(err),
		});
	}

	// 5. MCP scan operations (P2). The hourly workflow has a durable ledger,
	//    while the catalog summary distinguishes a transient due queue from a
	//    materially stale seven-day backlog. Both conditions keep stable keys so
	//    the digest pages transitions instead of repeating standing counts.
	try {
		const [
			{ getCatalogScanBacklogSummary },
			{ getLatestWorkflowRunRecordsByTypes },
		] = await Promise.all([
			import("@tedix/db/queries/catalog/catalog-scan-backlog"),
			import("@tedix/db/queries/workflow-runs"),
		]);
		const [backlog, latestRuns] = await Promise.all([
			getCatalogScanBacklogSummary(db),
			getLatestWorkflowRunRecordsByTypes(db, ["mcp_scan"]),
		]);
		conditions.push(
			...mcpScanOperationalConditions(backlog, latestRuns[0] ?? null, nowMs),
		);
	} catch (err) {
		console.warn("[health-digest] MCP scan operations check failed", {
			exception: safeExceptionTopology(err),
		});
	}

	// Successful projection, not lease activity, is the progress signal.
	// Without graph database config nothing drains, so every consumer would
	// read as stalled; skip the probe.
	if (options.graphProjectionConfigured)
		try {
			const { listGraphProjectionConsumerHealth } =
				await import("@tedix/db/queries/graph-projection/backlog");
			conditions.push(
				...graphProjectionConsumerHealthConditions(
					await listGraphProjectionConsumerHealth(db),
					nowMs,
				),
			);
		} catch (err) {
			console.warn("[health-digest] graph projection consumer check failed", {
				exception: safeExceptionTopology(err),
			});
		}

	return conditions;
}
