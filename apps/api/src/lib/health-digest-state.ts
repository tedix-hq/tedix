/**
 * Platform-health digest state: the condition shape, the reconcile against
 * stored ops_alert_state, and the digest email built from that diff.
 */

import type {
	NewOpsAlertStateRow,
	OpsAlertStateRow,
} from "@tedix/db/schema/ops-alert-state";
import type { BillingGatewayReconciliationRow } from "@tedix/db/schema/billing-gateway-reconciliations";

export type HealthSeverity = "P1" | "P2";

export interface HealthCondition {
	/** Deterministic condition identity (the ops_alert_state key). */
	key: string;
	severity: HealthSeverity;
	/** Escalation rank; an open condition re-pages only when this rises. */
	bucketRank: number;
	/** One-line summary for the subject + body. */
	detail: string;
}

export interface ReconcileResult {
	newConditions: HealthCondition[];
	escalated: Array<{ condition: HealthCondition; fromDetail: string }>;
	resolved: OpsAlertStateRow[];
	ongoing: Array<{ condition: HealthCondition; state: OpsAlertStateRow }>;
	/** Rows to upsert (every still-firing condition). */
	writes: NewOpsAlertStateRow[];
	/** Keys to mark resolved (were open, no longer firing). */
	resolvedKeys: string[];
}

/**
 * Conditions reconciled by faster, direct probes retain their own lifecycle.
 * The daily digest may read the same ledger, but it must not infer "resolved"
 * merely because an independently-owned condition was absent from its detector
 * set. Cloudflare credential drift clears only after a complete provider probe.
 */
export function filterHealthDigestOwnedAlertStates(
	states: OpsAlertStateRow[],
): OpsAlertStateRow[] {
	return states.filter(
		(state) => !state.conditionKey.startsWith("cloudflare-credential-drift:"),
	);
}

/**
 * Pure diff of the current firing set against stored open state. New conditions
 * page; conditions whose escalation bucket rose page as ESCALATED; unchanged
 * open conditions are suppressed (state refreshed, no page); open conditions no
 * longer firing resolve.
 */
export function reconcileHealthConditions(
	conditions: HealthCondition[],
	openStates: OpsAlertStateRow[],
	nowIso: string,
): ReconcileResult {
	const openByKey = new Map(openStates.map((s) => [s.conditionKey, s]));
	const firingKeys = new Set(conditions.map((c) => c.key));

	const newConditions: HealthCondition[] = [];
	const escalated: ReconcileResult["escalated"] = [];
	const ongoing: ReconcileResult["ongoing"] = [];
	const writes: NewOpsAlertStateRow[] = [];

	for (const c of conditions) {
		const prev = openByKey.get(c.key);
		if (!prev) {
			newConditions.push(c);
			writes.push({
				conditionKey: c.key,
				severity: c.severity,
				metricBucket: String(c.bucketRank),
				detail: c.detail,
				status: "open",
				firstSeenAt: nowIso,
				lastSeenAt: nowIso,
				lastNotifiedAt: nowIso,
				notifyCount: 1,
			});
			continue;
		}
		const prevRank = storedBucketRank(prev.metricBucket);
		if (c.bucketRank > prevRank) {
			escalated.push({ condition: c, fromDetail: prev.detail });
			writes.push({
				conditionKey: c.key,
				severity: c.severity,
				metricBucket: String(c.bucketRank),
				detail: c.detail,
				status: "open",
				firstSeenAt: prev.firstSeenAt,
				lastSeenAt: nowIso,
				lastNotifiedAt: nowIso,
				notifyCount: (prev.notifyCount ?? 0) + 1,
			});
		} else {
			ongoing.push({ condition: c, state: prev });
			writes.push({
				conditionKey: c.key,
				severity: prev.severity,
				metricBucket: String(prevRank),
				detail: c.detail,
				status: "open",
				firstSeenAt: prev.firstSeenAt,
				lastSeenAt: nowIso,
				lastNotifiedAt: prev.lastNotifiedAt ?? null,
				notifyCount: prev.notifyCount ?? 0,
			});
		}
	}

	const resolved = openStates.filter((s) => !firingKeys.has(s.conditionKey));
	return {
		newConditions,
		escalated,
		resolved,
		ongoing,
		writes,
		resolvedKeys: resolved.map((s) => s.conditionKey),
	};
}

function storedBucketRank(
	metricBucket: OpsAlertStateRow["metricBucket"],
): number {
	const rank = Number(metricBucket);
	return Number.isFinite(rank) ? rank : 0;
}

/** Keep an open condition visible when its detector could not read evidence. */
export function unverifiedOngoing(
	state: OpsAlertStateRow,
	source: string,
): ReconcileResult["ongoing"][number] {
	return {
		state,
		condition: {
			key: state.conditionKey,
			severity: state.severity as HealthSeverity,
			bucketRank: storedBucketRank(state.metricBucket),
			detail: `${source}; still unresolved (current status unknown): ${state.detail}`,
		},
	};
}

export interface HealthDigest {
	subject: string;
	text: string;
}

/**
 * Build the digest email, or return null when nothing warrants sending — a
 * non-weekly run with no NEW/ESCALATED/RESOLVED transitions (fire-only). On a
 * weekly run it always returns a message (the dead-man's-switch heartbeat).
 */
export function buildHealthDigest(
	result: ReconcileResult,
	opts: {
		isWeeklyHeartbeat: boolean;
		nowIso: string;
		/** Latest ledger-vs-AI-Gateway reconciliation, appended when a digest goes out. */
		gatewayReconciliation?: BillingGatewayReconciliationRow[];
	},
): HealthDigest | null {
	const { newConditions, escalated, resolved, ongoing } = result;
	const hasChanges =
		newConditions.length > 0 || escalated.length > 0 || resolved.length > 0;

	if (!hasChanges && !opts.isWeeklyHeartbeat) return null;

	const sections: string[] = [];
	if (newConditions.length > 0) {
		sections.push(
			`NEW:\n${newConditions
				.map((c) => `  • [${c.severity}] ${c.detail}`)
				.join("\n")}`,
		);
	}
	if (escalated.length > 0) {
		sections.push(
			`ESCALATED:\n${escalated
				.map(
					(e) =>
						`  • [${e.condition.severity}] ${e.condition.detail} (was: ${e.fromDetail})`,
				)
				.join("\n")}`,
		);
	}
	if (resolved.length > 0) {
		sections.push(
			`RESOLVED:\n${resolved
				.map((s) => `  ✓ ${s.detail || s.conditionKey}`)
				.join("\n")}`,
		);
	}
	if (opts.isWeeklyHeartbeat && ongoing.length > 0) {
		sections.push(
			`STILL OPEN:\n${ongoing
				.map(
					(o) =>
						`  • [${o.state.severity}] ${o.condition.detail} (since ${o.state.firstSeenAt})`,
				)
				.join("\n")}`,
		);
	}

	// Subject: stable filterable prefix + severity + count + top condition.
	const active = [...newConditions, ...escalated.map((e) => e.condition)];
	const activeCount = active.length;
	// P1 sorts before P2 lexically, so the first is the highest severity.
	const topSeverity =
		[...active].sort((a, b) => a.severity.localeCompare(b.severity))[0]
			?.severity ?? "P2";
	const topDetail =
		newConditions[0]?.detail ??
		escalated[0]?.condition.detail ??
		resolved[0]?.detail ??
		"";

	let subject: string;
	if (activeCount > 0) {
		subject = `[Tedix Health] ${topSeverity} · ${activeCount} issue${activeCount === 1 ? "" : "s"} · ${topDetail}`;
	} else if (resolved.length > 0) {
		subject = `[Tedix Health] ✓ resolved · ${topDetail}`;
	} else if (ongoing.length > 0) {
		subject = `[Tedix Health] ${ongoing.length} open · weekly summary`;
	} else {
		subject = "[Tedix Health] ✓ nominal · no open incidents";
	}

	const isPureHeartbeat =
		!hasChanges && opts.isWeeklyHeartbeat && ongoing.length === 0;
	const header = isPureHeartbeat
		? "Weekly platform-health heartbeat — no incidents fired in the reporting window. This liveness beat confirms the health digest cron is running."
		: `Platform-health digest at ${opts.nowIso}.`;
	const reconciliation = formatGatewayReconciliation(
		opts.gatewayReconciliation ?? [],
	);
	if (reconciliation) sections.push(reconciliation);
	const body =
		sections.length > 0 ? `${header}\n\n${sections.join("\n\n")}` : header;

	return {
		subject,
		text: `${body}\n\nFire-only digest (silence = healthy); the weekly Monday heartbeat confirms liveness. Source: apps/api platform-health cron over D1.`,
	};
}

// ============================================================================
// Detectors — each fail-soft so one broken probe never suppresses the others.
// ============================================================================

/** Coarse staleness ladder (hours) for cost-ledger-dark escalation buckets. */
export const LEDGER_STALE_BUCKETS_HOURS = [6, 24, 72, 168] as const;

export function stalenessBucketRank(hoursStale: number): number {
	let rank = 0;
	for (let i = 0; i < LEDGER_STALE_BUCKETS_HOURS.length; i++) {
		if (hoursStale >= LEDGER_STALE_BUCKETS_HOURS[i]!) rank = i + 1;
	}
	return rank;
}

export function usd(micros: number): string {
	const sign = micros < 0 ? "-" : "";
	return `${sign}$${(Math.abs(micros) / 1_000_000).toFixed(2)}`;
}

/** Provider-day totals of the latest reconciliation, one line each. */
function formatGatewayReconciliation(
	rows: BillingGatewayReconciliationRow[],
): string | null {
	const totals = rows.filter((row) => row.model === "");
	if (totals.length === 0) return null;
	const day = totals[0]!.day;
	return `LEDGER VS AI GATEWAY (${day}):\n${totals
		.map((row) => {
			const c = row.coverage;
			if (!c) return `  • ${row.provider}: call coverage not yet checked`;
			return `  • ${row.provider}: ${c.missingCallCount} missing calls, gateway estimate ${usd(c.missingCostMicros)} (${c.missingUnpricedCallCount} unpriced); tokens ${c.tokenMismatchCallCount} mismatches / ${c.tokenCheckedCallCount} checked (${c.tokenUnknownCallCount} unknown); platform overhead ${c.platformOverheadCallCount} calls, ${usd(c.platformOverheadCostMicros)}`;
		})
		.join("\n")}`;
}
