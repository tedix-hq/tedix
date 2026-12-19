import type { DbClient } from "@tedix/db/client";
import { loadKnownGatewayAttributionIds } from "@tedix/db/queries/gateway-log-ingestion";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";

/**
 * Demote attribution ids that do not exist to NULL.
 *
 * A gateway log's `cf-aig-metadata` is CALLER-SUPPLIED and is not trustworthy as
 * a foreign key, but `tedi_call_costs.org_id` / `.tedi_id` are REAL FKs. One row
 * naming an org or tedi that does not exist — a deleted row, or a synthetic id
 * like `b3b5a1c0-0000-0000-0000-000000000000` — raises
 * `FOREIGN KEY constraint failed`. That aborts the whole BATCHED insert, and
 * because the cursor is only advanced AFTER a successful insert, the next tick
 * re-fetches the same page, hits the same row, and fails identically. The ledger
 * wedges permanently on a single poisoned row.
 *
 * Not hypothetical: ingestion wedged on exactly this at 2026-07-07T10:15Z and
 * wrote ZERO rows for the next 7 days. Org usage, per-tedi cost, and Stripe
 * metering all silently flat-lined — and the `cost-latency-anomaly-watcher`
 * (which diffs the last 24h against a 7d baseline) could never fire, because
 * BOTH windows were empty. A broken watcher is indistinguishable from a quiet
 * one, so nothing surfaced it.
 *
 * Unknown ids are demoted to NULL rather than dropped: the row's tokens and cost
 * are still real and worth recording. NULL attribution is already a first-class
 * state here — `sessionType: "unattributed"` rows carry a NULL org_id.
 *
 * Pure, so the wedge condition is unit-testable without a live D1.
 */
export function demoteUnknownAttribution(
	rows: NewTediCallCost[],
	knownOrgIds: ReadonlySet<string>,
	knownTediIds: ReadonlySet<string>,
): {
	rows: NewTediCallCost[];
	unknownOrgIds: string[];
	unknownTediIds: string[];
} {
	const unknownOrgIds = new Set<string>();
	const unknownTediIds = new Set<string>();

	const sanitized = rows.map((row) => {
		let { orgId, tediId } = row;
		if (orgId && !knownOrgIds.has(orgId)) {
			unknownOrgIds.add(orgId);
			orgId = null;
		}
		if (tediId && !knownTediIds.has(tediId)) {
			unknownTediIds.add(tediId);
			tediId = null;
		}
		const sessionType: NewTediCallCost["sessionType"] = !orgId
			? "unattributed"
			: !tediId &&
				  (row.sessionType === "tedi" || row.sessionType === "tedi_observer")
				? "kernel"
				: row.sessionType;
		return orgId === row.orgId &&
			tediId === row.tediId &&
			sessionType === row.sessionType
			? row
			: { ...row, orgId, tediId, sessionType };
	});

	return {
		rows: sanitized,
		unknownOrgIds: [...unknownOrgIds],
		unknownTediIds: [...unknownTediIds],
	};
}

/** Resolve which of the batch's referenced orgs/tedis actually exist. */
export async function loadKnownAttribution(
	db: DbClient,
	rows: NewTediCallCost[],
): Promise<{ orgIds: Set<string>; tediIds: Set<string> }> {
	const orgIds = [
		...new Set(rows.map((r) => r.orgId).filter((v): v is string => !!v)),
	];
	const tediIds = [
		...new Set(rows.map((r) => r.tediId).filter((v): v is string => !!v)),
	];

	const known = await loadKnownGatewayAttributionIds(db, {
		organizationIds: orgIds,
		tediIds,
	});

	return {
		orgIds: new Set(known.organizationIds),
		tediIds: new Set(known.tediIds),
	};
}
