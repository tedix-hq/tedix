/**
 * Platform-Health Alert Digest
 *
 * The "went dark/dead" counterpart to the cost-anomaly digest (which pages when
 * spend spikes up). This pages when a pipeline or cron goes silent — a failure
 * mode that can otherwise hide for days (an empty cost ledger, silently
 * unscheduled cognitive crons). Runs daily at 08:00 UTC from the apps/api cron.
 *
 * Design:
 * - FIRE-ONLY: silence == healthy. No daily "all green" mail (the top cause of
 *   alert fatigue). A weekly Monday dead-man's-switch heartbeat distinguishes
 *   healthy silence from a dead digest cron.
 * - STATE-TRACKED dedup via ops_alert_state: emails NEW / ESCALATED / RESOLVED
 *   transitions, never an unchanged open condition — the mechanism that keeps
 *   the digest trustworthy. Escalation fires on coarse BUCKETS, not raw deltas.
 * - EDGES not LEVELS: only real state changes get in (ingestion dark, a newly-
 *   dark cron), never standing levels (blocked counts, quality scores) that are
 *   never zero and would train the recipient to filter the sender.
 */

import type { BillingGatewayReconciliationRow } from "@tedix/db/schema/billing-gateway-reconciliations";
import {
	assertFleetAuthorityAvailable,
	resolveFleetAuthorityDb,
} from "./fleet-authority";
import {
	ATTRIBUTION_CONDITION_KEYS,
	cloudflareCostHealthConditions,
	GATEWAY_RECONCILIATION_CONDITION_PREFIX,
	gatewayReconciliationHealthConditions,
	PRICING_CONDITION_KEY,
	providerAttributionHealthConditions,
	providerPricingHealthConditions,
	UNRESERVED_CONDITION_KEY,
	unreservedTokenCallConditions,
} from "./health-digest-billing-conditions";
import { collectHealthConditions } from "./health-digest-conditions";
import {
	buildHealthDigest,
	filterHealthDigestOwnedAlertStates,
	reconcileHealthConditions,
	unverifiedOngoing,
} from "./health-digest-state";
import { safeExceptionTopology } from "./safe-log-metadata";

export interface HealthDigestRunResult {
	conditionCount: number;
	newCount: number;
	escalatedCount: number;
	resolvedCount: number;
	emailed: boolean;
}

/**
 * Run the daily platform-health digest: detect → reconcile against stored state
 * → persist → email NEW/ESCALATED/RESOLVED (or the weekly heartbeat). Never
 * throws into the cron; the caller also guards. A no-op on email delivery until
 * HEALTH_ALERT_EMAIL is set, but the structured `platform.health.digest` log
 * fires every run regardless.
 */
export async function runPlatformHealthDigest(
	env: CloudflareEnv,
	opts: { scheduledTimeMs: number },
): Promise<HealthDigestRunResult> {
	const { listOpenAlertStates, recordAlertState, markAlertsResolved } =
		await import("@tedix/db/queries/ops-alert-state");
	assertFleetAuthorityAvailable(env);
	const db = resolveFleetAuthorityDb(env);

	const nowMs = opts.scheduledTimeMs;
	const nowIso = new Date(nowMs).toISOString();
	// Weekly dead-man's-switch heartbeat on Mondays (UTC day 1).
	const isWeeklyHeartbeat = new Date(nowMs).getUTCDay() === 1;

	const { getGraphDbSecrets } = await import("../integrations/graph-db/client");
	const conditions = await collectHealthConditions(db, nowMs, {
		graphProjectionConfigured: getGraphDbSecrets(env) !== null,
	});
	const verifiedCloudflareCostKeys = new Set<string>();
	try {
		const { listCloudflareDailyCosts } =
			await import("@tedix/db/queries/billing/cloudflare-costs");
		const day = new Date(nowMs - 86_400_000).toISOString().slice(0, 10);
		const from = new Date(nowMs - 8 * 86_400_000).toISOString().slice(0, 10);
		const rows = await listCloudflareDailyCosts(db, from, day);
		conditions.push(...cloudflareCostHealthConditions(rows, day));
		// Only a service with yesterday and all seven prior days can resolve its alert.
		for (const row of rows.filter((row) => row.day === day)) {
			const previous = rows.filter(
				(prior) =>
					prior.accountId === row.accountId &&
					prior.service === row.service &&
					prior.day < day,
			);
			if (new Set(previous.map((prior) => prior.day)).size === 7)
				verifiedCloudflareCostKeys.add(
					`cloudflare-cost-jump:${row.accountId}:${row.service}`,
				);
		}
	} catch (error) {
		console.error("[health-digest] Cloudflare cost query failed", {
			exception: safeExceptionTopology(error),
		});
	}
	let pricingQuerySucceeded = false;
	try {
		const { getRecentProviderPricingHealth } =
			await import("@tedix/db/queries/billing/provider-pricing-health");
		const pricing = await getRecentProviderPricingHealth(db, {
			sinceInclusive: new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(),
			untilExclusive: nowIso,
		});
		conditions.push(...providerPricingHealthConditions(pricing));
		pricingQuerySucceeded = true;
	} catch (error) {
		console.error("[health-digest] provider pricing evidence query failed", {
			exception: safeExceptionTopology(error),
		});
	}
	let attributionQuerySucceeded = false;
	try {
		const { getRecentProviderAttributionHealth } =
			await import("@tedix/db/queries/billing/provider-attribution-health");
		const coverage = await getRecentProviderAttributionHealth(db, {
			sinceInclusive: new Date(nowMs - 24 * 60 * 60 * 1000).toISOString(),
			untilExclusive: nowIso,
		});
		conditions.push(...providerAttributionHealthConditions(coverage));
		attributionQuerySucceeded = true;
	} catch (error) {
		console.error(
			"[health-digest] provider attribution evidence query failed",
			{
				exception: safeExceptionTopology(error),
			},
		);
	}
	let unreservedQuerySucceeded = false;
	try {
		const { listUnreservedTokenCallGroups, readUnreservedTokenCallTotals } =
			await import("@tedix/db/queries/billing/unreserved-token-calls");
		// created_at is stored as `YYYY-MM-DD HH:MM:SS`; compare in that form.
		const storedTime = (ms: number) =>
			new Date(ms).toISOString().slice(0, 19).replace("T", " ");
		const window = {
			sinceInclusive: storedTime(nowMs - 24 * 60 * 60 * 1000),
			untilExclusive: storedTime(nowMs),
		};
		const totals = await readUnreservedTokenCallTotals(db, window);
		const { groups } = totals.undeclaredCalls
			? await listUnreservedTokenCallGroups(db, window, { limit: 20 })
			: { groups: [] };
		conditions.push(...unreservedTokenCallConditions(totals, groups));
		unreservedQuerySucceeded = true;
	} catch (error) {
		console.error("[health-digest] unreserved token call query failed", {
			exception: safeExceptionTopology(error),
		});
	}
	let gatewayReconciliation: BillingGatewayReconciliationRow[] = [];
	let gatewayReconciliationQuerySucceeded = false;
	try {
		const { getLatestGatewayReconciliation } =
			await import("@tedix/db/queries/billing/gateway-reconciliation");
		gatewayReconciliation = await getLatestGatewayReconciliation(db);
		conditions.push(
			...gatewayReconciliationHealthConditions(gatewayReconciliation, nowMs),
		);
		gatewayReconciliationQuerySucceeded = true;
	} catch (error) {
		console.error("[health-digest] gateway reconciliation query failed", {
			exception: safeExceptionTopology(error),
		});
	}
	// On a failed read, open reconciliation alerts stay open instead of resolving.
	const gatewayReconciliationKey = (key: string) =>
		key.startsWith(GATEWAY_RECONCILIATION_CONDITION_PREFIX);
	const attributionKey = (key: string) =>
		ATTRIBUTION_CONDITION_KEYS.some((candidate) => candidate === key);
	const ownedStates = filterHealthDigestOwnedAlertStates(
		await listOpenAlertStates(db),
	);
	const unverifiedPricingStates = pricingQuerySucceeded
		? []
		: ownedStates.filter(
				(state) => state.conditionKey === PRICING_CONDITION_KEY,
			);
	const unverifiedAttributionStates = attributionQuerySucceeded
		? []
		: ownedStates.filter((state) => attributionKey(state.conditionKey));
	const result = reconcileHealthConditions(
		conditions,
		ownedStates.filter(
			(state) =>
				(!state.conditionKey.startsWith("cloudflare-cost-jump:") ||
					verifiedCloudflareCostKeys.has(state.conditionKey)) &&
				(pricingQuerySucceeded ||
					state.conditionKey !== PRICING_CONDITION_KEY) &&
				(unreservedQuerySucceeded ||
					state.conditionKey !== UNRESERVED_CONDITION_KEY) &&
				(attributionQuerySucceeded || !attributionKey(state.conditionKey)) &&
				(gatewayReconciliationQuerySucceeded ||
					!gatewayReconciliationKey(state.conditionKey)),
		),
		nowIso,
	);
	// Retain the unresolved incident in presentation, without claiming a fresh
	// observation or adding a persistence write/resolution on detector failure.
	for (const state of ownedStates.filter(
		(state) =>
			state.conditionKey.startsWith("cloudflare-cost-jump:") &&
			!verifiedCloudflareCostKeys.has(state.conditionKey),
	))
		result.ongoing.push(
			unverifiedOngoing(state, "Cloudflare daily cost evidence unavailable"),
		);
	for (const state of unverifiedPricingStates)
		result.ongoing.push(
			unverifiedOngoing(state, "Provider pricing evidence source unavailable"),
		);
	for (const state of unverifiedAttributionStates)
		result.ongoing.push(
			unverifiedOngoing(
				state,
				"Provider attribution evidence source unavailable",
			),
		);
	if (!unreservedQuerySucceeded) {
		for (const state of ownedStates.filter(
			(state) => state.conditionKey === UNRESERVED_CONDITION_KEY,
		)) {
			result.ongoing.push(
				unverifiedOngoing(
					state,
					"Unreserved token call evidence source unavailable",
				),
			);
		}
	}
	if (!gatewayReconciliationQuerySucceeded) {
		for (const state of ownedStates.filter((state) =>
			gatewayReconciliationKey(state.conditionKey),
		)) {
			result.ongoing.push(
				unverifiedOngoing(
					state,
					"Gateway reconciliation evidence source unavailable",
				),
			);
		}
	}

	// Persist state (open upserts + resolutions) before emailing.
	for (const row of result.writes) {
		try {
			await recordAlertState(db, row);
		} catch (err) {
			console.warn("[health-digest] failed to persist alert state", {
				conditionKey: row.conditionKey,
				exception: safeExceptionTopology(err),
			});
		}
	}
	if (result.resolvedKeys.length > 0) {
		try {
			await markAlertsResolved(db, result.resolvedKeys, nowIso);
		} catch (err) {
			console.warn("[health-digest] failed to mark resolutions", {
				exception: safeExceptionTopology(err),
			});
		}
	}

	const digest = buildHealthDigest(result, {
		isWeeklyHeartbeat,
		nowIso,
		gatewayReconciliation,
	});
	let emailed = false;
	// Deliver via the shared multi-channel egress. Each channel self-gates, so
	// the webhook backstop fires even when HEALTH_ALERT_EMAIL is empty — the
	// whole point of the dead-man's-switch having an independent second path.
	if (digest) {
		try {
			const { sendOpsAlert } = await import("./ops-alert-egress");
			const res = await sendOpsAlert(env, {
				subject: digest.subject,
				text: digest.text,
				emailRecipients: env.HEALTH_ALERT_EMAIL,
				webhookUrl: env.HEALTH_ALERT_WEBHOOK,
				fromName: "Tedix Platform Health",
				meta: {
					firing: conditions.length,
					new: result.newConditions.length,
					escalated: result.escalated.length,
					resolved: result.resolved.length,
					weeklyHeartbeat: isWeeklyHeartbeat,
				},
			});
			emailed = res.emailed;
		} catch (err) {
			console.warn("[health-digest] alert egress failed", {
				exception: safeExceptionTopology(err),
			});
		}
	}

	console.log(
		JSON.stringify({
			signal: "platform.health.digest",
			asOf: nowIso,
			firing: conditions.length,
			new: result.newConditions.length,
			escalated: result.escalated.length,
			resolved: result.resolved.length,
			ongoing: result.ongoing.length,
			emailed,
			weeklyHeartbeat: isWeeklyHeartbeat,
		}),
	);

	return {
		conditionCount: conditions.length,
		newCount: result.newConditions.length,
		escalatedCount: result.escalated.length,
		resolvedCount: result.resolved.length,
		emailed,
	};
}
