import {
	anyIds,
	jsonParameter,
	jsonRead,
	jsonType,
	jsonWrite,
	pgTextArray,
} from "../../core-store/pg-sql";
import {
	workAttempts,
	workItemComments,
	workItems,
} from "../../schema-pg/tables/work";
import {
	and,
	desc,
	eq,
	getColumns,
	inArray,
	isNull,
	or,
	sql,
	type SQL,
} from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DbQueryClient } from "../../query-client";
import { observerFlag } from "../repository-observer";

export function shipRunRepository(runUrl: string) {
	try {
		const url = new URL(runUrl);
		const match = url.pathname.match(/^\/([^/]+\/[^/]+)\/actions\/runs\/\d+$/);
		return url.protocol === "https:" && url.hostname === "github.com"
			? match?.[1]
			: undefined;
	} catch {
		return undefined;
	}
}

export function shipStepScope(db: DbQueryClient, repository: string) {
	const items = workItems;
	const prefix = `https://github.com/${repository}/actions/runs/`;
	return and(
		inArray(items.metadataSource, [
			"cloud-ops-ship",
			"cloud-ops-postdeploy-smoke",
		]),
		sql`substr(${jsonRead(items.metadata, ["runUrl"])}, 1, ${prefix.length}) = ${prefix}`,
	);
}

/**
 * True when a release contains every commit a record saw fail: the one it was
 * opened for and each later one noted on it. A record without a known commit
 * stays open, because nothing shows that a release fixed it.
 */
export function failedCommitsContained(contained: readonly string[]) {
	const items = workItems;
	const comments = workItemComments;
	const filed = jsonRead(items.metadata, ["productSha"]);
	const observed = jsonRead(items.metadata, ["event", "sha"]);
	return sql`coalesce(${filed}, ${observed}) IS NOT NULL AND (${filed} IS NULL OR ${anyIds(filed, contained)}) AND (${observed} IS NULL OR ${anyIds(observed, contained)}) AND NOT EXISTS (SELECT 1 FROM ${comments} failure WHERE failure.org_id = ${items.orgId} AND failure.work_item_id = ${items.id} AND failure.metadata ->> 'source' = 'ship-failure' AND NOT (${anyIds(sql`failure.metadata ->> 'sha'`, contained)}))`;
}

function notAfter(db: DbQueryClient, time: SQL, cutoff: string) {
	return sql`(${time})::timestamptz <= ${cutoff}::timestamptz`;
}

/** A retry keeps the incident's owner, diagnosis and repair budget. */
export async function appendOpenShipAlert(
	db: DbQueryClient,
	p: {
		orgId: string;
		scope: SQL | undefined;
		sha: string;
		runUrl: string;
		now: string;
		metadata: Record<string, JsonValue>;
	},
) {
	const items = workItems;
	const comments = workItemComments;
	const attempts = workAttempts;
	const [row] = await db
		.select(getColumns(items))
		.from(items)
		.where(
			and(
				eq(items.orgId, p.orgId),
				sql`${items.disposition} IN ('proposed','accepted')`,
				p.scope,
			),
		)
		.orderBy(desc(items.createdAt), desc(items.id))
		.limit(1);
	if (!row) return null;
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(`${row.id}:${p.sha}:${p.runUrl}`),
	);
	const commentId = [...new Uint8Array(digest)]
		.map((b) => b.toString(16).padStart(2, "0"))
		.join("");
	const occurredAt =
		typeof p.metadata.occurredAt === "string" ? p.metadata.occurredAt : p.now;
	const failedJob = jsonRead(items.metadata, ["failedJob"]);
	const awaitsDeploy = p.metadata.awaitsDeploy;
	await db.batch([
		db
			.insert(comments)
			.values({
				id: commentId,
				orgId: p.orgId,
				workItemId: row.id,
				authorType: "system",
				authorId: "ship",
				body: `Ship failed again at ${p.sha}.\nRun: ${p.runUrl}`,
				metadata: { source: "ship-failure", sha: p.sha, runUrl: p.runUrl },
				createdAt: p.now,
			})
			.onConflictDoNothing(),
		db
			.update(items)
			.set({
				metadata: jsonWrite(items.metadata, ["latestShipFailure"], {
					...p.metadata,
					sha: p.sha,
					runUrl: p.runUrl,
					occurredAt,
				}),
				updatedAt: p.now,
			})
			.where(
				and(
					eq(items.orgId, p.orgId),
					eq(items.id, row.id),
					sql`${items.disposition} IN ('proposed','accepted')`,
					notAfter(
						db,
						sql`coalesce(${jsonRead(items.metadata, ["latestShipFailure", "occurredAt"])}, ${occurredAt})`,
						occurredAt,
					),
				),
			),
		...(Array.isArray(awaitsDeploy) && awaitsDeploy.length
			? [
					db
						.update(items)
						.set({
							metadata: sql`jsonb_set(${items.metadata}, '{awaitsDeploy}', ${awaitedSurfaces()} || ${jsonParameter(awaitsDeploy)})`,
						})
						.where(
							and(
								eq(items.orgId, p.orgId),
								eq(items.id, row.id),
								sql`${items.disposition} IN ('proposed','accepted')`,
							),
						),
				]
			: []),
		db
			.update(items)
			.set({
				disposition: "cancelled",
				cancelledAt: p.now,
				updatedAt: p.now,
				version: sql`${items.version} + 1`,
				metadata: jsonWrite(items.metadata, ["shipSupersededBy"], row.id),
			})
			.where(
				and(
					eq(items.orgId, p.orgId),
					p.scope,
					// An incident of another failed job is no duplicate, even when
					// both carry the observer's record of their run.
					sql`${failedJob} IS NOT DISTINCT FROM ${row.metadata?.failedJob ?? null}::text`,
					sql`${items.disposition} IN ('proposed','accepted')`,
					sql`(${items.createdAt} < ${row.createdAt} OR (${items.createdAt} = ${row.createdAt} AND ${items.id} < ${row.id}))`,
					notAfter(
						db,
						sql`coalesce(${jsonRead(items.metadata, ["latestShipFailure", "occurredAt"])}, ${jsonRead(items.metadata, ["event", "occurredAt"])}, ${items.createdAt})`,
						occurredAt,
					),
					sql`NOT EXISTS (SELECT 1 FROM ${attempts} active_attempt WHERE active_attempt.org_id = ${items.orgId} AND active_attempt.work_item_id = ${items.id} AND active_attempt.runtime_state IN ('queued','running','waiting','retrying') AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${p.now}))`,
				),
			),
	]);
	return row;
}

/** Surfaces only a config push selected: no later release owes them a deploy. */
function awaitedSurfaces() {
	return sql`coalesce(${jsonRead(workItems.metadata, ["awaitsDeploy"], "json")}, '[]'::jsonb)`;
}

function openIncidentForJob(db: DbQueryClient, repository: string) {
	const failedJob = ["failedJob"];
	return and(
		shipStepScope(db, repository),
		sql`${jsonType(workItems.metadata, failedJob)} = 'string' AND trim(${jsonRead(workItems.metadata, failedJob)}) <> ''`,
	);
}

/**
 * The incident Ship filed for the run the observer reports. It takes over the
 * observer's record: event, lessons, diagnosis deadline and the one retry. Its
 * project stays as filed, because changing it would void a running Attempt. A
 * run whose incidents all closed after this failure returns a closed one, so a
 * late report opens nothing.
 */
export async function joinShipIncident(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId: string;
		runUrl: string;
		occurredAt: string;
		deadline: string | null;
		observationId: string;
		metadata: Record<string, JsonValue>;
		now: string;
	},
) {
	const repository = shipRunRepository(p.runUrl);
	if (!repository) return null;
	const items = workItems;
	const comments = workItemComments;
	const open = sql`${items.disposition} IN ('proposed','accepted')`;
	const covering = await db
		.select(getColumns(items))
		.from(items)
		.where(
			and(
				eq(items.orgId, p.orgId),
				openIncidentForJob(db, repository),
				or(isNull(items.projectId), eq(items.projectId, p.projectId)),
				sql`(${jsonRead(items.metadata, ["runUrl"])} = ${p.runUrl} OR EXISTS (SELECT 1 FROM ${comments} failure WHERE failure.org_id = ${items.orgId} AND failure.work_item_id = ${items.id} AND failure.metadata ->> 'source' = 'ship-failure' AND failure.metadata ->> 'runUrl' = ${p.runUrl}))`,
			),
		)
		.orderBy(
			sql`CASE WHEN ${open} THEN 0 ELSE 1 END`,
			// The incident that already carries the diagnosis and retry keeps them.
			sql`CASE WHEN ${jsonRead(items.metadata, ["event"], "json")} IS NULL THEN 1 ELSE 0 END`,
			desc(items.createdAt),
			desc(items.id),
		)
		.limit(20);
	const incident = covering[0];
	if (!incident) return null;
	if (!["proposed", "accepted"].includes(incident.disposition))
		return (
			covering.find((row) => {
				const closedAt =
					shipRecoveryTime(row.metadata) ?? row.cancelledAt ?? row.completedAt;
				return closedAt && Date.parse(p.occurredAt) <= Date.parse(closedAt);
			}) ?? null
		);
	const [joined] = await db
		.update(items)
		.set({
			deadline: sql`coalesce(${items.deadline}, ${p.deadline})`,
			metadata: sql`${items.metadata} || ${jsonParameter({
				...p.metadata,
				...(p.metadata.targetWorkItemId === p.observationId
					? { targetWorkItemId: incident.id }
					: {}),
			})}`,
			updatedAt: p.now,
		})
		.where(
			and(
				eq(items.orgId, p.orgId),
				eq(items.id, incident.id),
				open,
				// A later run of the same incident keeps its diagnosis and retry.
				sql`${jsonRead(items.metadata, ["event"], "json")} IS NULL`,
			),
		)
		.returning(getColumns(items));
	return joined ?? incident;
}

/** When the release that closed a Ship record went live. */
export function shipRecoveryTime(
	metadata: Record<string, JsonValue> | null | undefined,
) {
	const recovery = metadata?.shipRecovery as
		| { occurredAt?: unknown }
		| undefined;
	return typeof recovery?.occurredAt === "string"
		? recovery.occurredAt
		: undefined;
}

/** The reverse order: the observer reported the run before Ship filed it. */
export async function joinShipObservation(
	db: DbQueryClient,
	p: {
		id: string;
		orgId: string;
		repository: string;
		title: string;
		description?: string;
		sha: string;
		runUrl: string;
		metadata: Record<string, JsonValue>;
		now: string;
	},
) {
	const items = workItems;
	const prefix = `https://github.com/${p.repository}/actions/runs/`;
	const eventRun = jsonRead(items.metadata, ["event", "evidenceUrl"]);
	const latest = (key: string) =>
		jsonRead(items.metadata, ["latestShipFailure", key]);
	const scope = and(
		eq(items.orgId, p.orgId),
		sql`${items.disposition} IN ('proposed','accepted')`,
		sql`${observerFlag(db)} = 1`,
		sql`${jsonRead(items.metadata, ["event", "kind"])} = 'ship_red'`,
		sql`substr(${eventRun}, 1, ${prefix.length}) = ${prefix}`,
		sql`${jsonRead(items.metadata, ["failedJob"])} IS NULL`,
		sql`(${p.runUrl} IN (${eventRun}, ${latest("runUrl")}) OR ${p.sha} IN (${jsonRead(items.metadata, ["event", "sha"])}, ${latest("sha")}))`,
	);
	const [row] = await db
		.select({
			id: items.id,
			lastRun: sql<string>`coalesce(${latest("runUrl")}, ${eventRun})`.as(
				"last_run",
			),
		})
		.from(items)
		.where(scope)
		.orderBy(desc(items.createdAt), desc(items.id))
		.limit(1);
	if (!row) return null;
	const [updated] = await db.batch([
		db
			.update(items)
			.set({
				metadata: sql`${items.metadata} || ${jsonParameter({
					...p.metadata,
					...(row.lastRun === p.runUrl
						? {}
						: {
								latestShipFailure: {
									...p.metadata,
									sha: p.sha,
									runUrl: p.runUrl,
									occurredAt: p.now,
								},
							}),
				})}`,
				updatedAt: p.now,
			})
			.where(and(scope, eq(items.id, row.id)))
			.returning(getColumns(items)),
		db
			.insert(workItemComments)
			.values({
				id: p.id,
				orgId: p.orgId,
				workItemId: row.id,
				authorType: "system",
				authorId: "ship",
				body: [p.title, p.description].filter(Boolean).join("\n\n"),
				metadata: { source: "ship-incident", sha: p.sha, runUrl: p.runUrl },
				createdAt: p.now,
			})
			.onConflictDoNothing(),
	]);
	return updated[0] ?? null;
}

export async function settleShipStepAlerts(
	db: DbQueryClient,
	p: {
		orgId: string;
		runUrl: string;
		steps?: string[];
		all: boolean;
		/** Failed commits this release contains, its own included. */
		contained: readonly string[];
		/** Surfaces this run put live. */
		deployedSurfaces?: readonly string[];
		occurredAt?: string;
		now: string;
	},
) {
	const repository = shipRunRepository(p.runUrl);
	if (!repository) return [];
	const items = workItems;
	const attempts = workAttempts;
	const scope = and(
		eq(items.orgId, p.orgId),
		openIncidentForJob(db, repository),
		sql`${items.disposition} IN ('proposed','accepted')`,
		failedCommitsContained(p.contained),
	);
	const failedBefore = notAfter(
		db,
		sql`coalesce(${jsonRead(items.metadata, ["latestShipFailure", "occurredAt"])}, ${items.createdAt})`,
		p.occurredAt ?? p.now,
	);
	if (p.deployedSurfaces?.length)
		await db
			.update(items)
			.set({
				metadata: sql`jsonb_set(${items.metadata}, '{awaitsDeploy}', ${awaitedSurfaces()} - ${pgTextArray(p.deployedSurfaces)}::text[])`,
				updatedAt: p.now,
			})
			.where(
				and(
					scope,
					sql`${jsonType(items.metadata, ["awaitsDeploy"])} = 'array' AND ${awaitedSurfaces()} <> '[]'::jsonb`,
					// Another job of the failed run may still have deployed it.
					or(
						failedBefore,
						sql`coalesce(${jsonRead(items.metadata, ["latestShipFailure", "runUrl"])}, ${jsonRead(items.metadata, ["runUrl"])}) = ${p.runUrl}`,
					),
				),
			);
	if (!p.all && !p.steps?.length) return [];
	const step = jsonRead(items.metadata, ["failedJob"]);
	const recovered = p.all
		? sql`1 = 1`
		: sql`(${sql.join(
				(p.steps ?? []).map((s) =>
					s === "deploy" ? sql`${step} LIKE 'deploy:%'` : sql`${step} = ${s}`,
				),
				sql` OR `,
			)})`;
	return db
		.update(items)
		.set({
			disposition: "cancelled",
			cancelledAt: p.now,
			updatedAt: p.now,
			version: sql`${items.version} + 1`,
			metadata: jsonWrite(items.metadata, ["shipRecovery"], {
				runUrl: p.runUrl,
				occurredAt: p.occurredAt ?? p.now,
			}),
		})
		.where(
			and(
				scope,
				recovered,
				sql`${awaitedSurfaces()} = '[]'::jsonb`,
				failedBefore,
				sql`NOT EXISTS (SELECT 1 FROM ${attempts} active_attempt WHERE active_attempt.org_id = ${items.orgId} AND active_attempt.work_item_id = ${items.id} AND active_attempt.runtime_state IN ('queued','running','waiting','retrying') AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${p.now}))`,
			),
		)
		.returning({
			id: items.id,
			sha: sql<string | null>`${jsonRead(items.metadata, ["event", "sha"])}`.as(
				"sha",
			),
		});
}
