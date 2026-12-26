import {
	TASK_AREAS,
	TASK_DIFFICULTIES,
	TASK_SIZES,
	type TaskFeatures,
} from "@tedix/api-contract/schemas/task-features";
import {
	WORK_ITEM_KIND_VALUES,
	type WorkItemKind,
} from "@tedix/db/schema/work-item-enums";
import type { RoutingOutcomeSummary } from "@tedix/db/schema/routing-mode";
import type { DbQueryClient } from "@tedix/db/query-client";
import {
	claimRoutingOutcomeSnapshotRefresh,
	listRequestedRoutingOutcomeSnapshots,
	readLatestRoutingOutcomeFinish,
	readRoutingOutcomeSnapshot,
	requestRoutingOutcomeSnapshotRefresh,
	saveRoutingOutcomeSnapshot,
} from "@tedix/db/queries/work-items/routing-outcome-snapshots";
import { summarizeRoutingOutcomes } from "@tedix/db/queries/work-items/routing-outcome-summaries";
import { z } from "zod";
import { safeExceptionTopology } from "../../lib/safe-log-metadata";
import type { BaseContext } from "../orpc";

const WINDOW_MS = 30 * 86_400_000;
/**
 * A summary younger than this is served even when Attempts settled since. One
 * refresh reads 30 days of Attempts on the database every page shares, and
 * somewhere an Attempt settles every minute or two.
 */
const MIN_AGE_MS = 15 * 60_000;
/** A summary this old is refreshed even with no newly settled Attempt. */
const MAX_AGE_MS = 30 * 60_000;
/** One refresh's Postgres budget. It reads about 1,000 pages of stored facts. */
const REFRESH_BUDGET_MS = 15_000;
/** Longer than a refresh, so a failed one waits this long before its retry. */
const LEASE_MS = 5 * 60_000;
/** A tick starts no further refresh after this, leaving the rest to the next. */
const TICK_MS = 60_000;
const TICK_LIMIT = 20;

export type RoutingOutcomeScope = {
	orgId: string;
	viewerUserId?: string;
	workKind?: WorkItemKind;
	checks?: "only" | "exclude";
	features?: TaskFeatures;
};

// Old snapshots contain tier charges that cannot be checked after aggregation.
// Request a fresh summary while still letting queued legacy refreshes finish.
const COST_VERSION = 2;

function scopeKeyOf(scope: RoutingOutcomeScope) {
	return JSON.stringify([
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
		COST_VERSION,
	]);
}

const ScopeKeySchema = z.tuple([
	z.enum(WORK_ITEM_KIND_VALUES).nullable(),
	z.enum(["only", "exclude"]).nullable(),
	z.string().nullable(),
	z
		.tuple([
			z.enum(TASK_DIFFICULTIES).nullable(),
			z.enum(TASK_AREAS).nullable(),
			z.enum(TASK_SIZES).nullable(),
		])
		.nullable(),
	z.literal(COST_VERSION).optional(),
]);

function scopeOf(orgId: string, scopeKey: string): RoutingOutcomeScope | null {
	let parsed: unknown;
	try {
		parsed = JSON.parse(scopeKey);
	} catch {
		return null;
	}
	const result = ScopeKeySchema.safeParse(parsed);
	if (!result.success) return null;
	const [workKind, checks, viewerUserId, features] = result.data;
	return {
		orgId,
		workKind: workKind ?? undefined,
		checks: checks ?? undefined,
		viewerUserId: viewerUserId ?? undefined,
		features: features
			? { difficulty: features[0], area: features[1], size: features[2] }
			: undefined,
	};
}

/**
 * The 30-day routing outcome summary from its stored snapshot. A choice asks
 * for one per filter and never aggregates: a snapshot older
 * than MAX_AGE_MS, or than MIN_AGE_MS and the latest settled Attempt, is marked
 * for refreshRoutingOutcomeSnapshots and served as stored. Null until a
 * filter's first refresh finishes.
 */
export async function readRoutingOutcomes(
	context: Pick<BaseContext, "db">,
	scope: RoutingOutcomeScope,
	{
		now,
		budgetMs,
		requireRecent,
	}: { now: number; budgetMs: number; requireRecent?: boolean },
): Promise<RoutingOutcomeSummary[] | null> {
	const { db } = context;
	const key = { orgId: scope.orgId, scopeKey: scopeKeyOf(scope) };
	const { snapshot, latestFinishedAt } = await readRoutingOutcomeSnapshot(db, {
		...key,
		budgetMs,
	});
	const stored = snapshot?.summary ?? null;
	const ageMs = snapshot?.computedAt
		? now - Date.parse(snapshot.computedAt)
		: Number.POSITIVE_INFINITY;
	const recent = ageMs < MAX_AGE_MS;
	const settledSince =
		latestFinishedAt !== null &&
		(!snapshot?.sourceFinishedAt ||
			latestFinishedAt > snapshot.sourceFinishedAt);
	const fresh = ageMs < MIN_AGE_MS || (recent && !settledSince);
	if (!fresh && (!snapshot || snapshot.computedAt))
		await requestRoutingOutcomeSnapshotRefresh(db, key).catch((error) => {
			console.warn(
				"routing outcome snapshot refresh request failed",
				safeExceptionTopology(error),
			);
		});
	if (requireRecent && !recent) return null;
	return stored;
}

/**
 * Logs how long each summary read took, failed ones included. Scope logs name
 * only their slowest statement, so a fast summary never shows up there.
 */
async function timedSummary<T>(read: Promise<T>): Promise<T> {
	const started = Date.now();
	let outcome = "failed";
	try {
		const summary = await read;
		outcome = "succeeded";
		return summary;
	} finally {
		console.info(
			JSON.stringify({
				event: "routing_outcome_summary_read",
				outcome,
				summaryMs: Date.now() - started,
			}),
		);
	}
}

/**
 * Recomputes the summaries choices asked for, one at a time. Runs from the
 * two-minute cron path, so no choice waits on it.
 */
export async function refreshRoutingOutcomeSnapshots(
	db: DbQueryClient,
	now: () => number = Date.now,
): Promise<{ refreshed: number; failed: number }> {
	const started = now();
	const requested = await listRequestedRoutingOutcomeSnapshots(db, {
		now: new Date(started).toISOString(),
		limit: TICK_LIMIT,
	});
	let refreshed = 0;
	let failed = 0;
	for (const key of requested) {
		const at = now();
		if (at - started >= TICK_MS) break;
		const atIso = new Date(at).toISOString();
		const claimed = await claimRoutingOutcomeSnapshotRefresh(db, {
			...key,
			now: atIso,
			leaseUntil: new Date(at + LEASE_MS).toISOString(),
		});
		if (!claimed) continue;
		const scope = scopeOf(key.orgId, key.scopeKey);
		try {
			if (!scope) throw new Error("Unreadable routing outcome scope key");
			const latestFinishedAt = await readLatestRoutingOutcomeFinish(db, key);
			const summary = await timedSummary(
				summarizeRoutingOutcomes(db, {
					...scope,
					since: new Date(at - WINDOW_MS).toISOString(),
					until: atIso,
					budgetMs: REFRESH_BUDGET_MS,
				}),
			);
			await saveRoutingOutcomeSnapshot(db, {
				...key,
				summary,
				sourceFinishedAt: latestFinishedAt,
				computedAt: atIso,
			});
			refreshed++;
		} catch (error) {
			failed++;
			console.warn(
				"routing outcome snapshot refresh failed",
				safeExceptionTopology(error),
			);
		}
	}
	return { refreshed, failed };
}
