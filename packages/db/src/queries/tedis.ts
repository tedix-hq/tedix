/**
 * Tedi Query Helpers
 * Database queries for tedi instance management
 *
 * Tedis are durable worker identities with runtime profiles and body adapters.
 * Each tedi belongs to an organization for multi-tenant isolation.
 */

import { and, eq, isNull, lte, or, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import type { NewTedi, Tedi } from "../schema/tedis";
import type {
	NewTediCustomDomain,
	TediCustomDomain,
} from "../schema/tedi-custom-domains";
import { canonicalTediOwner, getTediById } from "./tedi-reads";
import { unixTime } from "../core-store/pg-sql";
import { apps } from "../schema-pg/tables/access";
import { tediCustomDomains, tedis } from "../schema-pg/tables/tedis";
import {
	buildAddGatewayTediStatement,
	sharedGatewayPredicate,
} from "./app-gateway-membership";

// ============================================================================
// Write Operations
// ============================================================================

/**
 * `isolate_agent_id` names the tedi's stored runtime object. It is the tedi's
 * own id, never its slug: a slug is free again after a retire or a purge.
 */
export async function createTedi(
	db: DbClient,
	data: Omit<NewTedi, "isolateAgentId">,
	gatewayId?: string,
): Promise<Tedi> {
	const id = data.id ?? crypto.randomUUID();
	const ownerUserId =
		data.ownerUserId == null
			? null
			: await canonicalTediOwner(db, data.organizationId, data.ownerUserId);
	// If the gateway was removed or disabled after discovery, the subquery
	// yields NULL. The organization NOT NULL constraint rolls back the batch.
	const organizationId = gatewayId
		? sql`(${db
				.select({ organizationId: apps.organizationId })
				.from(apps)
				.where(
					and(
						sharedGatewayPredicate(data.organizationId, gatewayId),
						sql`${apps.metadata} #> '{mcpConfig,aggregateTedis}' @> jsonb_build_array(jsonb_build_object('slug', ${data.slug}::text))`,
					),
				)})`
		: data.organizationId;
	const insert = db
		.insert(tedis)
		.values({ ...data, organizationId, id, isolateAgentId: id, ownerUserId })
		.returning();
	const results = gatewayId
		? (
				await db.batch([
					buildAddGatewayTediStatement(
						db,
						data.organizationId,
						gatewayId,
						data.slug,
					),
					insert,
				])
			)[1]
		: await insert;
	return results[0]!;
}

/**
 * Update a tedi
 */
export async function updateTedi(
	db: DbClient,
	tediId: string,
	data: Partial<Omit<NewTedi, "id" | "organizationId">>,
): Promise<Tedi | undefined> {
	if (data.ownerUserId != null) {
		const existing = await getTediById(db, tediId);
		if (!existing) return undefined;
		data = {
			...data,
			ownerUserId: await canonicalTediOwner(
				db,
				existing.organizationId,
				data.ownerUserId,
			),
		};
	}
	const results = await db
		.update(tedis)
		.set({
			...data,
			updatedAt: sql`(CURRENT_TIMESTAMP)`,
		})
		.where(eq(tedis.id, tediId))
		.returning();
	return results[0];
}

export interface RetireTediParams {
	tediId: string;
	/** ISO-8601 retirement stamp recorded on the row. */
	retiredAt: string;
}

/**
 * Retire a tedi — the non-destructive replacement for `deleteTedi` on the
 * ordinary `tedis.delete` path.
 *
 * Every tediId-scoped table is `ON DELETE CASCADE`, so removing the row erases
 * the worker's memory_facts, tedi_rationale_records, tedi_artifacts,
 * tedi_runtime_events, skill_entries/skill_runs, tedi_expertise,
 * tedi_growth_snapshots and tedi_entrustment_grants — the customer-owned
 * cognitive state the product promises survives. Retiring keeps the parent row
 * so the cascade never fires.
 *
 * One conditional UPDATE, not a transaction: the
 * `retired_at IS NULL` predicate makes this a CAS, so a concurrent or repeated
 * retire returns `undefined` instead of overwriting the first retirement stamp
 * or double-renaming the slug. It performs four things at once:
 *
 * 1. stamps `retired_at` and preserves the pre-retirement name in
 *    `retired_slug`;
 * 2. renames `slug` to `<slug>-retired-<tediId>` — both slug uniques are
 *    permanent, and the retired row would otherwise hold the org's chosen name
 *    forever. The tedi id makes the new value collision-free, and the caller
 *    has already purged the `tedi:{slug}` Descope login, so nothing external
 *    still depends on the old value;
 * 3. pins `isolate_agent_id` to the pre-retirement slug when it was null.
 *    The Durable Object instance name is
 *    `coalesce(isolate_agent_id, slug)`, so without this the rename would
 *    silently repoint the worker at a different, empty DO and strand its
 *    runtime state;
 * 4. parks the runtime at `status='paused'` + `runtime_state='archived'`, the
 *    same reversible stage-1 posture `tedis.decommission` already applies.
 */
export async function retireTedi(
	db: DbClient,
	params: RetireTediParams,
): Promise<Tedi | undefined> {
	const results = await db
		.update(tedis)
		.set({
			retiredAt: params.retiredAt,
			retiredSlug: sql`${tedis.slug}`,
			slug: sql`${tedis.slug} || '-retired-' || ${tedis.id}`,
			isolateAgentId: sql`coalesce(${tedis.isolateAgentId}, ${tedis.slug})`,
			status: "paused",
			runtimeState: "archived",
			updatedAt: sql`(CURRENT_TIMESTAMP)`,
		})
		.where(and(eq(tedis.id, params.tediId), isNull(tedis.retiredAt)))
		.returning();
	return results[0];
}

/**
 * Hard-delete a tedi row and everything the FK cascade takes with it.
 *
 * IRREVERSIBLE and memory-destroying: this is the purge primitive, reachable
 * only through `tedis.decommission` with `hardPurge` + a matching `confirmSlug`.
 * The ordinary `tedis.delete` path uses `retireTedi` instead.
 */
export async function deleteTedi(db: DbClient, tediId: string): Promise<void> {
	await db.delete(tedis).where(eq(tedis.id, tediId));
}

/**
 * Update tedi heartbeat (called by tedi Workers)
 */
export async function updateTediHeartbeat(
	db: DbClient,
	tediId: string,
	data: {
		runtimeStatus: string;
		lastSyncAt: string | null;
		billingState?: "cold" | "warm" | "active";
		observedAt?: string;
		preserveFreshStart?: boolean;
	},
): Promise<void> {
	const observedAt = data.observedAt ?? new Date().toISOString();
	const runtimeStatus =
		data.runtimeStatus === "stopped" || data.runtimeStatus === "not_running"
			? "sleeping"
			: data.runtimeStatus;
	const demotesRuntime =
		runtimeStatus === "sleeping" ||
		runtimeStatus === "unknown" ||
		runtimeStatus === "error";

	await db
		.update(tedis)
		.set({
			runtimeStatus: runtimeStatus as Tedi["runtimeStatus"],
			lastSyncAt: data.lastSyncAt,
			lastSeenAt: new Date().toISOString(),
			...(data.billingState ? { billingState: data.billingState } : {}),
			updatedAt: sql`(CURRENT_TIMESTAMP)`,
		})
		.where(
			and(
				eq(tedis.id, tediId),
				data.preserveFreshStart && demotesRuntime
					? sql`NOT (
							${tedis.runtimeStatus} IN ('running', 'starting')
							AND ${tedis.lastSeenAt} IS NOT NULL
							AND ${unixTime(sql`replace(${tedis.lastSeenAt}, 'T', ' ')`)} > ${unixTime(sql`replace(${observedAt}, 'T', ' ')`)}
						)`
					: sql`1 = 1`,
			),
		);
}

// ============================================================================
// Custom Domain Operations
// ============================================================================

/**
 * List custom domains for a tedi
 */
export async function getCustomDomainsByTedi(
	db: DbClient,
	tediId: string,
): Promise<TediCustomDomain[]> {
	return db
		.select()
		.from(tediCustomDomains)
		.where(eq(tediCustomDomains.tediId, tediId));
}

/**
 * Get a custom domain by ID
 */
export async function getCustomDomainById(
	db: DbClient,
	domainId: string,
): Promise<TediCustomDomain | undefined> {
	const results = await db
		.select()
		.from(tediCustomDomains)
		.where(eq(tediCustomDomains.id, domainId));
	return results[0];
}

/**
 * Add a custom domain
 */
export async function addCustomDomain(
	db: DbClient,
	data: NewTediCustomDomain,
): Promise<TediCustomDomain> {
	const results = await db.insert(tediCustomDomains).values(data).returning();
	return results[0]!;
}

/**
 * Remove a custom domain
 */
export async function removeCustomDomain(
	db: DbClient,
	domainId: string,
): Promise<void> {
	await db.delete(tediCustomDomains).where(eq(tediCustomDomains.id, domainId));
}

/**
 * Update last_heartbeat_at to now (debounced user-activity signal).
 * Called by the tedi Worker middleware on external (non-service-binding) requests.
 */
export async function updateTediLastHeartbeat(
	db: DbClient,
	tediId: string,
): Promise<void> {
	await db
		.update(tedis)
		.set({
			lastHeartbeatAt: new Date().toISOString(),
			updatedAt: sql`(CURRENT_TIMESTAMP)`,
		})
		.where(eq(tedis.id, tediId));
}

/**
 * At most one activity or heartbeat clock write per tedi per window. The
 * tightest reader is the runtime status "maybe-alive" verdict, which counts
 * activity younger than 90 s as fresh; a clock at most 30 s behind keeps that
 * verdict right and leaves the hour-scale idle and sleep checks unaffected.
 */
const TEDI_ACTIVITY_WRITE_WINDOW_MS = 30_000;

/**
 * Promote a newly ingested cognitive-runtime event into the tedi's canonical
 * activity clocks without letting delayed/backfilled events move time backward.
 * The WHERE skips the write when the stored clock is already within the window
 * of this event, so a burst of events costs one write, not one per event.
 */
export async function updateTediRuntimeActivity(
	db: DbClient,
	tediId: string,
	timestamp: string,
	opts: { heartbeat?: boolean } = {},
): Promise<void> {
	const clock = opts.heartbeat ? tedis.lastHeartbeatAt : tedis.lastActivityAt;
	const windowStart = new Date(
		Date.parse(timestamp) - TEDI_ACTIVITY_WRITE_WINDOW_MS,
	).toISOString();
	await db
		.update(tedis)
		.set({
			...(opts.heartbeat
				? { lastHeartbeatAt: timestamp }
				: { lastActivityAt: timestamp }),
			updatedAt: sql`(CURRENT_TIMESTAMP)`,
		})
		.where(
			and(eq(tedis.id, tediId), or(isNull(clock), lte(clock, windowStart))),
		);
}
