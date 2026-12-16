import type { TaskFeatures } from "@tedix/api-contract/schemas/task-features";
import type { WorkItemKind } from "@tedix/db/schema/work-items";
import type { RoutingOutcomeSummary } from "@tedix/db/schema/routing-mode";
import {
	claimRoutingOutcomeSnapshotRefresh,
	readRoutingOutcomeSnapshot,
	saveRoutingOutcomeSnapshot,
} from "@tedix/db/queries/work-items/routing-outcome-snapshots";
import { summarizeRoutingOutcomes } from "@tedix/db/queries/work-items/routing-outcome-summaries";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import type { BaseContext } from "../orpc";

const WINDOW_MS = 30 * 86_400_000;
/** A summary this old is refreshed even with no newly settled Attempt. */
const MAX_AGE_MS = 30 * 60_000;
/** Cloudflare ends background work 30 s after the response. */
const REFRESH_BUDGET_MS = 20_000;
const LEASE_MS = 60_000;
/** The stored summary is returned this long before the caller's deadline. */
const STORED_MARGIN_MS = 100;

export type RoutingOutcomeScope = {
	orgId: string;
	viewerUserId?: string;
	workKind?: WorkItemKind;
	checks?: "only" | "exclude";
	features?: TaskFeatures;
};

/**
 * The 30-day routing outcome summary from its stored snapshot. Aggregating
 * `work_attempt_outcomes` on each choice hit the Postgres budget 169 times in
 * 2 h. A snapshot older than the latest settled Attempt, or than MAX_AGE_MS,
 * is refreshed with a longer budget; this choice uses the refresh if it ends
 * before `deadlineAt`, else the stored summary. A filter with no snapshot yet
 * waits for its first refresh; null means another request is computing it.
 */
export async function readRoutingOutcomes(
	context: Pick<BaseContext, "db" | "waitUntil">,
	scope: RoutingOutcomeScope,
	{
		now,
		budgetMs,
		deadlineAt,
	}: { now: number; budgetMs: number; deadlineAt: number },
): Promise<RoutingOutcomeSummary[] | null> {
	const { db } = context;
	const key = {
		orgId: scope.orgId,
		scopeKey: JSON.stringify([
			scope.workKind ?? null,
			scope.checks ?? null,
			scope.viewerUserId ?? null,
			scope.features
				? [
						scope.features.difficulty ?? null,
						scope.features.area ?? null,
						scope.features.size ?? null,
					]
				: null,
		]),
	};
	const { snapshot, latestFinishedAt } = await readRoutingOutcomeSnapshot(db, {
		...key,
		budgetMs,
	});
	const nowIso = new Date(now).toISOString();
	const stored = snapshot?.computedAt ? (snapshot.summary ?? []) : null;
	const age = snapshot?.computedAt
		? now - Date.parse(snapshot.computedAt)
		: Infinity;
	const behind =
		latestFinishedAt !== null &&
		(!snapshot?.sourceFinishedAt ||
			latestFinishedAt > snapshot.sourceFinishedAt);
	if (stored && !behind && age < MAX_AGE_MS) return stored;
	if (snapshot?.refreshingUntil && snapshot.refreshingUntil > nowIso)
		return stored;
	const claimed = await claimRoutingOutcomeSnapshotRefresh(db, {
		...key,
		now: nowIso,
		leaseUntil: new Date(now + LEASE_MS).toISOString(),
	});
	if (!claimed) return stored;
	const refresh = summarizeRoutingOutcomes(db, {
		...scope,
		since: new Date(now - WINDOW_MS).toISOString(),
		until: nowIso,
		budgetMs: REFRESH_BUDGET_MS,
	}).then(async (summary) => {
		await saveRoutingOutcomeSnapshot(db, {
			...key,
			summary,
			sourceFinishedAt: latestFinishedAt,
			computedAt: nowIso,
		});
		return summary;
	});
	// The caller's evidence deadline cuts a first summary's wait and keeps the
	// read running, so it is stored instead of cancelled at the short budget.
	if (!stored) return refresh;
	context.waitUntil?.(
		refresh.catch((error) => {
			console.warn(
				"routing outcome snapshot refresh failed",
				safeExceptionTopology(error),
			);
		}),
	);
	let timer: ReturnType<typeof setTimeout> | undefined;
	return Promise.race([
		refresh.catch(() => stored),
		new Promise<RoutingOutcomeSummary[]>((resolve) => {
			timer = setTimeout(
				() => resolve(stored),
				Math.max(0, deadlineAt - Date.now() - STORED_MARGIN_MS),
			);
		}),
	]).finally(() => clearTimeout(timer));
}
