import {
	and,
	asc,
	desc,
	eq,
	gte,
	inArray,
	isNull,
	lte,
	lt,
	or,
	sql,
} from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore, jsonRead } from "../core-store/dialect";
import { noteWorkItemChange } from "../core-store/work-change";
import type { DbQueryClient } from "../query-client";
import { workEvents as d1WorkEvents } from "../schema/work-events";
import { workItems as d1WorkItems } from "../schema/work-items";
import { createCommitResolver } from "./git-commit-aliases";
import { observerFlag } from "./repository-observer";

export interface RepositoryPushRecord {
	id: string;
	createdAt: string;
	sha: string;
	beforeSha: string | null;
	commitShas: string[];
	evidenceUrl: string | null;
	/** Latest Ship result per surface for this head, when Ship reported one. */
	shipResults: Record<string, ShipResult>;
}

export interface ShipResult {
	green: boolean;
	occurredAt: string;
	evidenceUrl: string | null;
}

function shipResultsOf(value: unknown): Record<string, ShipResult> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return {};
	const results: Record<string, ShipResult> = {};
	for (const [surface, result] of Object.entries(value)) {
		const { green, occurredAt, evidenceUrl } = (result ?? {}) as Record<
			string,
			unknown
		>;
		if (typeof green === "boolean" && typeof occurredAt === "string")
			results[surface] = {
				green,
				occurredAt,
				evidenceUrl: typeof evidenceUrl === "string" ? evidenceUrl : null,
			};
	}
	return results;
}

/**
 * Recorded pushes to the observed branch whose head or carried commits include
 * any of `shas`, oldest first. Main is fast-forward only, so a later push
 * contains every earlier one.
 */
export async function findRepositoryPushObservations(
	db: DbQueryClient,
	p: { orgId: string; projectId: string; shas: string[]; since: string },
): Promise<RepositoryPushRecord[]> {
	const workItems = coreTable(db, d1WorkItems);
	const resolver = createCommitResolver(db);
	const requested = [...new Set(p.shas)].slice(0, 30);
	await resolver.resolveMany(requested);
	const shas = [
		...new Set((await Promise.all(requested.map(resolver.aliasesFor))).flat()),
	];
	if (!shas.length) return [];

	const rows = await db
		.select({
			id: workItems.id,
			createdAt: workItems.createdAt,
			metadata: workItems.metadata,
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, p.orgId),
				eq(workItems.projectId, p.projectId),
				gte(workItems.createdAt, p.since),
				sql`${observerFlag(db)} = 1`,
				sql`${jsonRead(db, workItems.metadata, ["event", "kind"])} = 'push'`,
				sql`(${anyIds(db, jsonRead(db, workItems.metadata, ["event", "sha"]), shas)} OR EXISTS (SELECT 1 FROM ${coreStore(db) === "d1" ? sql`json_each(${workItems.metadata}, '$.event.commitShas')` : sql`jsonb_array_elements_text(coalesce(${jsonRead(db, workItems.metadata, ["event", "commitShas"], "json")}, '[]'::jsonb))`} c WHERE ${anyIds(db, sql`c.value`, shas)}))`,
			),
		)
		.orderBy(asc(workItems.createdAt), asc(workItems.id))
		.limit(100);
	return canonicalPushRecords(resolver, rows);
}

/**
 * One page of recorded pushes to the observed branch since `since`, newest
 * first. Pass the last record's `createdAt` and `id` as `before` for the next
 * page.
 */
export async function listRepositoryPushObservations(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId: string;
		since: string;
		before?: { createdAt: string; id: string };
		limit: number;
	},
): Promise<RepositoryPushRecord[]> {
	const workItems = coreTable(db, d1WorkItems);
	const rows = await db
		.select({
			id: workItems.id,
			createdAt: workItems.createdAt,
			metadata: workItems.metadata,
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, p.orgId),
				eq(workItems.projectId, p.projectId),
				gte(workItems.createdAt, p.since),
				sql`${observerFlag(db)} = 1`,
				sql`${jsonRead(db, workItems.metadata, ["event", "kind"])} = 'push'`,
				// The plain upper bound keeps the index range ordered, so a page
				// never sorts the rest of the lookback window.
				p.before ? lte(workItems.createdAt, p.before.createdAt) : undefined,
				p.before
					? or(
							lt(workItems.createdAt, p.before.createdAt),
							lt(workItems.id, p.before.id),
						)
					: undefined,
			),
		)
		.orderBy(desc(workItems.createdAt), desc(workItems.id))
		.limit(p.limit);
	return canonicalPushRecords(createCommitResolver(db), rows);
}

async function canonicalPushRecords(
	resolver: ReturnType<typeof createCommitResolver>,
	rows: {
		id: string;
		createdAt: string;
		metadata: Record<string, unknown> | null;
	}[],
): Promise<RepositoryPushRecord[]> {
	const records = rows.flatMap((row) => {
		const event = row.metadata?.event as
			| {
					sha?: unknown;
					beforeSha?: unknown;
					commitShas?: unknown;
					evidenceUrl?: unknown;
			  }
			| undefined;
		if (typeof event?.sha !== "string") return [];
		return [
			{
				id: row.id,
				createdAt: row.createdAt,
				sha: event.sha,
				beforeSha: typeof event.beforeSha === "string" ? event.beforeSha : null,
				commitShas: Array.isArray(event.commitShas)
					? event.commitShas.filter((s): s is string => typeof s === "string")
					: [],
				evidenceUrl:
					typeof event.evidenceUrl === "string" ? event.evidenceUrl : null,
				shipResults: shipResultsOf(row.metadata?.shipResults),
			},
		];
	});
	await resolver.resolveMany(
		records.flatMap((row) => [
			row.sha,
			...(row.beforeSha ? [row.beforeSha] : []),
			...row.commitShas,
		]),
	);
	return Promise.all(
		records.map(async (row) => ({
			...row,
			sha: await resolver.canonicalCommit(row.sha),
			beforeSha: row.beforeSha
				? await resolver.canonicalCommit(row.beforeSha)
				: null,
			commitShas: await Promise.all(
				row.commitShas.map(resolver.canonicalCommit),
			),
		})),
	);
}

/** Exact head pushes whose commit trailer identifies the Work they delivered. */
export async function findWorkImplementationPushes(
	db: DbQueryClient,
	params: {
		orgId: string;
		workItemId: string;
		commitShas: string[];
		since: string;
	},
) {
	const workItems = coreTable(db, d1WorkItems);
	const resolver = createCommitResolver(db);
	const requested = [...new Set(params.commitShas)].slice(0, 30);
	await resolver.resolveMany(requested);
	const shas = [
		...new Set((await Promise.all(requested.map(resolver.aliasesFor))).flat()),
	];
	if (!shas.length) return [];

	return db
		.select({
			id: workItems.id,
			projectId: workItems.projectId,
			metadata: workItems.metadata,
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, params.orgId),
				gte(workItems.createdAt, params.since),
				sql`${observerFlag(db)} = 1`,
				sql`${jsonRead(db, workItems.metadata, ["event", "kind"])} = 'push'`,
				sql`${jsonRead(db, workItems.metadata, ["event", "branch"])} = 'main'`,
				sql`${jsonRead(db, workItems.metadata, ["event", "workItemId"])} = ${params.workItemId}`,
				anyIds(db, jsonRead(db, workItems.metadata, ["event", "sha"]), shas),
			),
		)
		.limit(30);
}

/**
 * Stamps `landedAt` on the Work Items a landed push carried in its
 * `Work-Item:` trailers. The first observed landing wins; rows already
 * stamped keep their original instant. Ids that do not resolve to a Work
 * Item of the organization are ignored.
 */
export async function stampWorkItemsLandedAt(
	db: DbQueryClient,
	params: { orgId: string; workItemIds: readonly string[]; landedAt: string },
) {
	const ids = [...new Set(params.workItemIds)];
	const workItems = coreTable(db, d1WorkItems);
	const events = coreTable(db, d1WorkEvents);
	for (let offset = 0; offset < ids.length; offset += 50) {
		const match = and(
			eq(workItems.orgId, params.orgId),
			inArray(workItems.id, ids.slice(offset, offset + 50)),
			isNull(workItems.landedAt),
		);
		const [, rows] = await db.batch([
			db
				.insert(events)
				.select(
					db
						.select({
							id: sql<string>`'work-landed:' || ${workItems.id}`.as("id"),
							orgId: workItems.orgId,
							workItemId: sql<string>`${workItems.id}`.as("work_item_id"),
							eventType: sql<string>`'work.landed'`.as("event_type"),
							actorType: sql<"system">`'system'`.as("actor_type"),
							actorId: sql<string>`'repository-observer'`.as("actor_id"),
							occurredAt: sql<string>`${params.landedAt}`.as("occurred_at"),
						})
						.from(workItems)
						.where(match),
				)
				.onConflictDoNothing(),
			db
				.update(workItems)
				.set({ landedAt: params.landedAt })
				.where(match)
				.returning({ id: workItems.id }),
		]);
		for (const { id } of rows) noteWorkItemChange(params.orgId, id);
	}
}
