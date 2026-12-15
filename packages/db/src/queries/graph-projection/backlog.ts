import {
	and,
	asc,
	count,
	eq,
	exists,
	gt,
	isNull,
	max,
	min,
	notExists,
	or,
	sql,
} from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	graphProjectionConsumers as d1GraphProjectionConsumers,
	graphProjectionOutbox as d1GraphProjectionOutbox,
} from "../../schema/graph-projection";
import { coreStore, jsonRead } from "../../core-store/dialect";
import { organizations as d1Organizations } from "../../schema/organizations";
import { getGraphProjectionCursor } from "./lease-cursor";

/**
 * Ceiling on how many organizations one discovery tick probes. Rotation is
 * oldest-serviced-first, so a platform larger than this never starves anyone --
 * it just takes more than one tick to sweep the whole fleet.
 */
const GRAPH_PROJECTION_MAX_DISCOVERY_PROBES = 500;
const GRAPH_PROJECTION_DISCOVERY_PROBE_CHUNK = 100;

export type GraphProjectionBacklogStats = {
	cursor: number;
	highWaterSequence: number;
	pendingCount: number;
	retryCount: number;
	poisonedCount: number;
	oldestPendingAt: string | null;
};

/**
 * List every organization with an unacknowledged event, including a poisoned
 * head. Consumer recency provides fair rotation between busy organizations.
 *
 * Discovery is driven from the two SMALL sides rather than by DISTINCT-ing the
 * outbox. `SELECT DISTINCT organization_id` reads every outbox row even though
 * `idx_graph_projection_outbox_org_sequence` leads with that column -- SQLite
 * has no skip-scan, so it walks the whole index instead of seeking group to
 * group; joined against the consumer table that is hundreds of thousands of
 * rows every two minutes, all to return nothing. A per-organization probe
 * against the same index costs two rows, so the rewrite gives the same answer
 * for a tiny fraction of the reads.
 *
 * The two sides together are a complete cover: `graph_projection_consumers`
 * holds every organization that has ever been leased, and `organizations`
 * covers the ones that have not -- the consumer row is created by
 * `acquireGraphProjectionLease`, which necessarily runs AFTER discovery, so the
 * old `IS NULL` branch existed precisely to break that chicken-and-egg. An
 * organization is invisible to both only if its row was deleted before it was
 * ever projected, which no code path does and which production confirms (zero
 * outbox rows whose organization is missing).
 */
export async function listGraphProjectionOrganizations(
	db: DbClient,
	limit = 100,
	options?: {
		/**
		 * Skip a consumer whose last drain failed at or after this ISO instant:
		 * the dispatch-level backoff that keeps an unreachable graph database
		 * from being retried on every tick.
		 */
		failedSince?: string;
	},
): Promise<string[]> {
	const graphProjectionConsumers = coreTable(db, d1GraphProjectionConsumers);
	const organizations = coreTable(db, d1Organizations);
	const graphProjectionOutbox = coreTable(db, d1GraphProjectionOutbox);
	const wanted = Math.max(1, Math.min(500, Math.trunc(limit)));
	const consumers = db.$with("projection_candidates").as(
		db
			.select({
				organizationId:
					sql<string>`${graphProjectionConsumers.organizationId}`.as(
						"organization_id",
					),
				cursor:
					sql<number>`${graphProjectionConsumers.lastProjectedSequence}`.as(
						"cursor",
					),
				updatedAt:
					sql<string>`coalesce(${graphProjectionConsumers.updatedAt}, '')`.as(
						"updated_at",
					),
			})
			.from(graphProjectionConsumers)
			.where(
				options?.failedSince
					? or(
							isNull(graphProjectionConsumers.lastError),
							isNull(graphProjectionConsumers.updatedAt),
							sql`${graphProjectionConsumers.updatedAt} < ${options.failedSince}`,
						)
					: undefined,
			)
			.unionAll(
				db
					.select({
						organizationId: sql<string>`${organizations.id}`.as(
							"organization_id",
						),
						cursor: sql<number>`0`.as("cursor"),
						updatedAt: sql<string>`''`.as("updated_at"),
					})
					.from(organizations)
					.where(
						notExists(
							db
								.select({ one: sql`1` })
								.from(graphProjectionConsumers)
								.where(
									eq(graphProjectionConsumers.organizationId, organizations.id),
								),
						),
					),
			)
			.orderBy(sql`updated_at`, sql`organization_id`)
			.limit(GRAPH_PROJECTION_MAX_DISCOVERY_PROBES),
	);
	const rows = await db
		.with(consumers)
		.select({ organizationId: consumers.organizationId })
		.from(consumers)
		.where(
			exists(
				db
					.select({ one: sql`1` })
					.from(graphProjectionOutbox)
					.where(
						and(
							eq(
								graphProjectionOutbox.organizationId,
								consumers.organizationId,
							),
							gt(graphProjectionOutbox.sequence, consumers.cursor),
						),
					),
			),
		)
		.orderBy(asc(consumers.updatedAt), asc(consumers.organizationId))
		.limit(wanted);
	return rows.map((row) => row.organizationId);
}

/**
 * Fleet-only health evidence for the platform digest. Each indexed outbox probe
 * stays scoped to its consumer and starts after its acknowledged watermark.
 * Activity/lease timestamps deliberately cannot stand in for successful work.
 */
export async function listGraphProjectionConsumerHealth(db: DbClient) {
	const graphProjectionOutbox = coreTable(db, d1GraphProjectionOutbox);
	const graphProjectionConsumers = coreTable(db, d1GraphProjectionConsumers);
	const pendingHead = db
		.select({ createdAt: graphProjectionOutbox.createdAt })
		.from(graphProjectionOutbox)
		.where(
			and(
				eq(
					graphProjectionOutbox.organizationId,
					graphProjectionConsumers.organizationId,
				),
				gt(
					graphProjectionOutbox.sequence,
					graphProjectionConsumers.lastProjectedSequence,
				),
			),
		)
		.orderBy(asc(graphProjectionOutbox.sequence))
		.limit(1);
	return db
		.select({
			organizationId: graphProjectionConsumers.organizationId,
			lastSuccessAt: graphProjectionConsumers.lastSuccessAt,
			oldestPendingAt: sql<string | null>`(${pendingHead})`,
		})
		.from(graphProjectionConsumers)
		.orderBy(asc(graphProjectionConsumers.organizationId));
}

export async function getGraphProjectionBacklogStats(
	db: DbClient,
	organizationId: string,
): Promise<GraphProjectionBacklogStats> {
	const graphProjectionOutbox = coreTable(db, d1GraphProjectionOutbox);
	const cursor = await getGraphProjectionCursor(db, organizationId);
	const [row] = await db
		.select({
			highWaterSequence: max(graphProjectionOutbox.sequence),
			pendingCount: count(),
			retryCount: sql<number>`SUM(CASE WHEN ${graphProjectionOutbox.attemptCount} > 0 AND ${graphProjectionOutbox.poisonedAt} IS NULL THEN 1 ELSE 0 END)`,
			poisonedCount: sql<number>`SUM(CASE WHEN ${graphProjectionOutbox.poisonedAt} IS NOT NULL THEN 1 ELSE 0 END)`,
			oldestPendingAt: min(graphProjectionOutbox.createdAt),
		})
		.from(graphProjectionOutbox)
		.where(
			and(
				eq(graphProjectionOutbox.organizationId, organizationId),
				gt(graphProjectionOutbox.sequence, cursor),
			),
		);
	return {
		cursor,
		highWaterSequence: row?.highWaterSequence ?? cursor,
		pendingCount: row?.pendingCount ?? 0,
		retryCount: Number(row?.retryCount ?? 0),
		poisonedCount: Number(row?.poisonedCount ?? 0),
		oldestPendingAt: row?.oldestPendingAt ?? null,
	};
}

export type GraphProjectionBacklogMeasurement = {
	organizations: number;
	/** Pending events summed over organizations, each counted up to `cap`. */
	pending: number;
	/** Organizations whose backlog reached `cap`, so `pending` is a floor. */
	capped: number;
};

/**
 * Bounded backlog size for the given consumers: one indexed range count per
 * organization, each stopping at `cap` rows, composed into one D1 batch.
 */
export async function measureGraphProjectionBacklog(
	db: DbClient,
	consumers: readonly { organizationId: string; cursor: number }[],
	cap = 10_000,
): Promise<GraphProjectionBacklogMeasurement> {
	const graphProjectionOutbox = coreTable(db, d1GraphProjectionOutbox);
	const limit = Math.max(1, Math.min(50_000, Math.trunc(cap)));
	const bounded = consumers.slice(0, GRAPH_PROJECTION_DISCOVERY_PROBE_CHUNK);
	if (bounded.length === 0) return { organizations: 0, pending: 0, capped: 0 };
	const input = JSON.stringify(bounded);
	const candidates = db.$with("backlog_candidates").as(
		db
			.select({
				organizationId: jsonRead(db, sql`value`, ["organizationId"]).as(
					"organization_id",
				),
				cursor: jsonRead(db, sql`value`, ["cursor"], "number").as("cursor"),
			})
			.from(
				coreStore(db) === "postgres"
					? sql`jsonb_array_elements(${input}::text::jsonb) AS candidates(value)`
					: sql`json_each(${input})`,
			),
	);
	const pendingRows = db
		.select({ sequence: graphProjectionOutbox.sequence })
		.from(graphProjectionOutbox)
		.where(
			and(
				eq(graphProjectionOutbox.organizationId, candidates.organizationId),
				gt(graphProjectionOutbox.sequence, candidates.cursor),
			),
		)
		.limit(limit)
		.as("pending_rows");
	const results = await db
		.with(candidates)
		.select({
			pending: sql<number>`(${db.select({ pending: count() }).from(pendingRows)})`,
		})
		.from(candidates);
	let pending = 0;
	let capped = 0;
	for (const row of results) {
		const value = Number(row.pending ?? 0);
		pending += value;
		if (value >= limit) capped += 1;
	}
	return { organizations: bounded.length, pending, capped };
}

export async function countPendingGraphProjectionEvents(
	db: DbClient,
	organizationId: string,
	afterSequence: number,
): Promise<number> {
	const graphProjectionOutbox = coreTable(db, d1GraphProjectionOutbox);
	const [row] = await db
		.select({ count: count() })
		.from(graphProjectionOutbox)
		.where(
			and(
				eq(graphProjectionOutbox.organizationId, organizationId),
				gt(graphProjectionOutbox.sequence, afterSequence),
			),
		);
	return Number(row?.count ?? 0);
}
