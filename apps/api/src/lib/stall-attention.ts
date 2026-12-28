import type { DbClient } from "@tedix/db/client";
import { type ContinuityScope } from "@tedix/db/queries/work-items/stall-recovery";
import {
	listStallReceipts,
	readAttentionContinuityInputs,
} from "@tedix/db/queries/work-items/stall-receipts";
import {
	listAttentionContinuityScopes,
	listContinuityScopes,
} from "@tedix/db/queries/work-items/continuity-history";
import { assessContinuityPage } from "../jobs/stall-recovery";

/** How long a page read or an agent's attention read may reuse an inventory. */
export const CONTINUITY_INVENTORY_REUSE_MS = 60_000;

/**
 * An organization's inventories read a moment ago, per API isolate. The
 * inventory reads every Work Item of every active scope (about 90 statements
 * an hour at ~94 ms each on production, 24 Nov 2026), and every projects page
 * and every agent session's attention read asked for it again.
 */
const recentInventories = new Map<
	string,
	{ at: number; scopes: ContinuityScope[] }
>();

async function continuityScopes(
	db: DbClient,
	orgId: string,
	now: number,
	after: string,
	environment: string,
	reuseMs: number,
	historyScopeKeys?: string[],
): Promise<ContinuityScope[]> {
	const read = () =>
		historyScopeKeys
			? listAttentionContinuityScopes(
					db,
					after,
					orgId,
					environment,
					historyScopeKeys,
				)
			: listContinuityScopes(db, after, orgId, environment);
	if (reuseMs <= 0) return read();
	const key = JSON.stringify([orgId, environment, after, historyScopeKeys]);
	const recent = recentInventories.get(key);
	// Callers add to a scope while assessing it, so each gets its own copy.
	if (recent && now >= recent.at && now - recent.at < reuseMs)
		return structuredClone(recent.scopes);
	const scopes = await read();
	if (recentInventories.size >= 500) recentInventories.clear();
	recentInventories.set(key, { at: now, scopes: structuredClone(scopes) });
	return scopes;
}

/**
 * Read-only projection: browsing Attention never dispatches a recovery.
 * `reuseInventoryMs` lets a read reuse this organization's inventory from
 * that long ago; the recovery job never passes it and always reads afresh.
 */
export async function readContinuity(
	db: DbClient,
	orgId: string,
	now: Date,
	after = "",
	userId?: string,
	environment = "production",
	reuseInventoryMs = 0,
) {
	// Attention only shows stalls backed by accepted recoveries. It can count
	// kept cadence promises using the scope's creation time and completed Work.
	const [attentionReceipts, asks] = userId
		? await readAttentionContinuityInputs(
				db,
				orgId,
				userId,
				now.toISOString(),
				environment,
			)
		: ([undefined, []] as const);
	const scopes = await continuityScopes(
		db,
		orgId,
		now.getTime(),
		after,
		environment,
		reuseInventoryMs,
		attentionReceipts?.map((receipt) => receipt.key).sort(),
	);
	const [assessments, receipts] = await Promise.all([
		assessContinuityPage(db, scopes, now.getTime(), environment),
		attentionReceipts ??
			listStallReceipts(
				db,
				orgId,
				scopes.map((scope) => scope.key),
				environment,
			),
	]);
	const accepted = new Map(receipts.map((r) => [r.key, r]));
	const stalls = [];
	const promises = [];
	for (const [index, scope] of scopes.entries()) {
		const assessment = assessments[index]!;
		const href =
			scope.kind === "project"
				? `/work/projects/${scope.id}`
				: "/work?tab=planned&plan=goals";
		const receipt = accepted.get(scope.key);
		const current =
			receipt?.requestKey === `${assessment.incidentKey}:accepted`;
		if (
			assessment.promise &&
			(!userId || assessment.promise.status === "kept" || current)
		)
			promises.push({
				scopeId: scope.id,
				name: scope.name,
				href,
				...assessment.promise,
			});
		// A raw coverage gap is the system's responsibility. Expose only an accepted
		// recovery or a specific decision addressed to this viewer after that recovery.
		if (!receipt || receipt.tediId !== scope.tediId) continue;
		if (assessment.onlyParkedWork && assessment.promise?.status !== "missed")
			continue;
		const ask = asks.find(
			(ask) =>
				ask.creatorId === scope.tediId &&
				(scope.kind === "project"
					? ask.projectId === scope.id
					: ask.objectiveId === scope.id),
		);
		if (
			!ask &&
			!current &&
			now.getTime() - Date.parse(receipt.occurredAt) > 3_600_000
		)
			continue;

		stalls.push({
			scopeId: scope.id,
			name: scope.name,
			cause: ask ? "blocked on a human decision" : assessment.cause,
			reason: ask
				? `waiting for your decision: ${ask.need}`
				: scope.pendingCount === 0
					? "no open work — tedi asked to propose next goals"
					: "tedi resume requested",
			href: ask ? `/work/interactions/${encodeURIComponent(ask.id)}` : href,
			requestedAt: receipt.occurredAt,
			needsYou: !!ask,
		});
	}
	stalls.sort(
		(a, b) =>
			Number(b.needsYou) - Number(a.needsYou) ||
			b.requestedAt.localeCompare(a.requestedAt),
	);
	return {
		stalls,
		promises,
		next: scopes.length === 100 ? scopes.at(-1)!.key : null,
	};
}
