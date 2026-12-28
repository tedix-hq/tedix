import { and, eq, or, sql, type SQL } from "drizzle-orm";
import { RepositoryEventSchema } from "@tedix/api-contract/schemas/repository-observer";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import type { DbQueryClient } from "../query-client";
import {
	observationTime,
	observerFlag,
	openObservation,
	reportFlag,
} from "./repository-observer";
import { recordObservedWorkDeployments } from "./work-items/events";
import { openProductionVerificationPass } from "./work-items/production-verification-pass";
import { releaseWorkDeployBlocks } from "./work-items/deploy-blocks";
import {
	failedCommitsContained,
	settleShipStepAlerts,
	shipRunRepository,
	shipStepScope,
} from "./work-items/ship-alerts";
import { anyIds, jsonRead, jsonWrite } from "../core-store/pg-sql";
import {
	workAttempts,
	workItemComments,
	workItems,
} from "../schema-pg/tables/work";

const PUSH_OBSERVATION_RETENTION_HOURS = 24;

export function unappliedLesson() {
	return sql`EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(${jsonRead(workItems.metadata, ["latestReport", "lessons"], "json")}, '[]'::jsonb)) lesson(value) WHERE lesson.value ->> 'verdict' = 'not_applied')`;
}

/** Settled advisory records can still receive bounded reviews for one day. */
export function pendingObservation() {
	return sql`(${workItems.disposition} IN ('proposed','accepted') OR (${workItems.disposition} = 'cancelled' AND ${jsonRead(workItems.metadata, ["settleReason"])} = 'advisory push observation' AND ${observationTime(sql`${workItems.createdAt}`)} >= ${observationTime(sql`${new Date(Date.now() - 24 * 60 * 60_000).toISOString()}`)}))`;
}

export function settleableObservation(db: DbQueryClient, now: string) {
	return and(
		sql`${observerFlag(db)} = 1`,
		sql`${workItems.disposition} IN ('proposed','accepted')`,
		sql`NOT EXISTS (SELECT 1 FROM ${workAttempts} active_attempt WHERE active_attempt.org_id = ${workItems.orgId} AND active_attempt.work_item_id = ${workItems.id} AND active_attempt.runtime_state IN ('queued','running','waiting','retrying') AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${now}))`,
	);
}
export function settlementValues(now: string, reason: string | SQL) {
	return {
		disposition: "cancelled" as const,
		cancelledAt: now,
		updatedAt: now,
		version: sql`${workItems.version} + 1`,
		metadata: sql`${workItems.metadata} || jsonb_build_object('settleReason', ${reason}::text, 'settledAt', ${now}::text)`,
	};
}
/** The commits a release has to contain to close the open Ship records. */
export async function listOpenShipFailureCommits(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId: string;
		repository: string;
		branch: string;
		shipRepository?: string;
	},
) {
	const items = workItems;
	const comments = workItemComments;
	const rows = await db
		.select({
			filed: sql<string | null>`${jsonRead(items.metadata, ["productSha"])}`.as(
				"filed",
			),
			observed: sql<
				string | null
			>`${jsonRead(items.metadata, ["event", "sha"])}`.as("observed"),
			noted: sql<
				string[] | null
			>`(SELECT jsonb_agg(DISTINCT failure.metadata ->> 'sha') FROM ${comments} failure WHERE failure.org_id = ${items.orgId} AND failure.work_item_id = ${items.id} AND failure.metadata ->> 'source' = 'ship-failure')`.as(
				"noted",
			),
		})
		.from(items)
		.where(
			and(
				eq(items.orgId, p.orgId),
				sql`${items.disposition} IN ('proposed','accepted')`,
				or(
					p.shipRepository ? shipStepScope(db, p.shipRepository) : undefined,
					and(
						eq(items.projectId, p.projectId),
						sql`${observerFlag(db)} = 1`,
						sql`${jsonRead(items.metadata, ["event", "kind"])} = 'ship_red'`,
						sql`${jsonRead(items.metadata, ["event", "repository"])} = ${p.repository}`,
						sql`${jsonRead(items.metadata, ["event", "branch"])} = ${p.branch}`,
					),
				),
			),
		);
	return [
		...new Set(
			rows
				.flatMap((row) => [row.filed, row.observed, ...(row.noted ?? [])])
				.filter((sha) => /^[a-f0-9]{40}$/.test(sha ?? "")),
		),
	] as string[];
}

export async function settleRecoveredRepositoryShipObservations(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId: string;
		repository: string;
		branch: string;
		surface: string;
		sha?: string;
		/** Failed and deploy-blocked commits this release contains, besides sha itself. */
		liveCommits?: readonly string[];
		occurredAt?: string;
		evidenceUrl?: string;
		shipRepository?: string;
		green?: boolean;
		recoveredSteps?: string[];
		/** Surfaces this run put live, whatever its conclusion. */
		deployedSurfaces?: readonly string[];
		/** The push record of `sha`; it keeps the latest Ship result per surface. */
		pushObservationId?: string;
		now: string;
	},
) {
	if (p.pushObservationId && p.green !== undefined) {
		const [push] = await db
			.update(workItems)
			.set({
				metadata: jsonWrite(workItems.metadata, ["shipResults", p.surface], {
					green: p.green,
					occurredAt: p.occurredAt ?? p.now,
					evidenceUrl: p.evidenceUrl ?? null,
				}),
			})
			.where(
				and(
					eq(workItems.orgId, p.orgId),
					eq(workItems.projectId, p.projectId),
					eq(workItems.id, p.pushObservationId),
					sql`${jsonRead(workItems.metadata, ["event", "kind"])} = 'push'`,
				),
			)
			.returning({ metadata: workItems.metadata });
		const observed = RepositoryEventSchema.safeParse(
			push?.metadata?.event,
		).data;
		if (
			p.green &&
			observed?.kind === "push" &&
			observed.sha === p.sha &&
			observed.repository === p.repository &&
			observed.branch === p.branch
		) {
			await recordObservedWorkDeployments(db, {
				orgId: p.orgId,
				liveAt: p.occurredAt ?? p.now,
				surface: p.surface,
				repository: p.repository,
				work: [
					...(observed.workItemId
						? [{ workItemId: observed.workItemId, commitSha: observed.sha }]
						: []),
					...(observed.commits ?? []).flatMap((commit) =>
						commit.workItemId
							? [{ workItemId: commit.workItemId, commitSha: commit.sha }]
							: [],
					),
				],
			});
		}
	}
	const contained = [...(p.sha ? [p.sha] : []), ...(p.liveCommits ?? [])];
	let incidents: { id: string; sha: string | null }[] = [];
	if (
		p.evidenceUrl &&
		p.shipRepository &&
		shipRunRepository(p.evidenceUrl) === p.shipRepository
	)
		incidents = await settleShipStepAlerts(db, {
			orgId: p.orgId,
			runUrl: p.evidenceUrl,
			all: p.green !== false && p.surface === "all",
			steps: [
				...(p.recoveredSteps ?? [p.surface]),
				...(p.deployedSurfaces ?? []).map((surface) => `deploy:${surface}`),
			],
			contained,
			deployedSurfaces: p.deployedSurfaces,
			occurredAt: p.occurredAt,
			now: p.now,
		});
	if (p.green === false) return incidents;
	await releaseWorkDeployBlocks(db, {
		orgId: p.orgId,
		surface: p.surface,
		repository: p.repository,
		now: p.now,
		liveCommits: contained,
	});
	// A release starts the bundled production verification pass. It is
	// advisory: a failure here must never hold the deploy bookkeeping.
	await openProductionVerificationPass(db, {
		orgId: p.orgId,
		now: p.now,
		cadence: "after_release",
		release: { sha: p.sha, surface: p.surface, evidenceUrl: p.evidenceUrl },
	}).catch((error: unknown) =>
		console.warn("[production-verification] release pass failed", {
			orgId: p.orgId,
			exception: exceptionTopology(error),
		}),
	);
	const settlement = settlementValues(
		p.now,
		"no action needed: ship_green recovery",
	);
	const observations = await db
		.update(workItems)
		.set({
			...settlement,
			metadata: jsonWrite(settlement.metadata, ["shipRecovery"], {
				runUrl: p.evidenceUrl ?? null,
				occurredAt: p.occurredAt ?? p.now,
			}),
		})
		.where(
			and(
				eq(workItems.orgId, p.orgId),
				eq(workItems.projectId, p.projectId),
				sql`${jsonRead(workItems.metadata, ["event", "kind"])}='ship_red'`,
				sql`${jsonRead(workItems.metadata, ["event", "repository"])}=${p.repository}`,
				sql`${jsonRead(workItems.metadata, ["event", "branch"])}=${p.branch}`,
				sql`${jsonRead(workItems.metadata, ["event", "surface"])}=${p.surface}`,
				sql`${observationTime(sql`coalesce(${jsonRead(workItems.metadata, ["latestShipFailure", "occurredAt"])}, ${jsonRead(workItems.metadata, ["event", "occurredAt"])}, ${workItems.createdAt})`)} <= ${observationTime(sql`${p.occurredAt ?? p.now}`)}`,
				// Ship's own incidents close above, by job and deployed surface.
				sql`${jsonRead(workItems.metadata, ["failedJob"])} IS NULL`,
				failedCommitsContained(contained),
				settleableObservation(db, p.now),
			),
		)
		.returning({
			id: workItems.id,
			sha: sql<
				string | null
			>`${jsonRead(workItems.metadata, ["event", "sha"])}`.as("sha"),
		});
	return [...incidents, ...observations];
}

export async function settleRecoveredRepositoryCiObservations(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId: string;
		repository: string;
		branch: string;
		surface: string;
		occurredAt?: string;
		now: string;
	},
) {
	const scope = and(
		eq(workItems.orgId, p.orgId),
		eq(workItems.projectId, p.projectId),
		sql`${observerFlag(db)}=1`,
		sql`${jsonRead(workItems.metadata, ["event", "kind"])}='ci_red'`,
		sql`${jsonRead(workItems.metadata, ["event", "repository"])}=${p.repository}`,
		sql`${jsonRead(workItems.metadata, ["event", "branch"])}=${p.branch}`,
		sql`${jsonRead(workItems.metadata, ["event", "surface"])}=${p.surface}`,
		sql`${observationTime(sql`coalesce(${jsonRead(workItems.metadata, ["latestCiFailure", "occurredAt"])}, ${jsonRead(workItems.metadata, ["event", "occurredAt"])}, ${workItems.createdAt})`)} <= ${observationTime(sql`${p.occurredAt ?? p.now}`)}`,
	);
	return db.batch([
		// Active attempts keep their lifecycle, but their late reports cannot reopen alerts.
		// Stamp each alert once: readers only test presence, and re-stamping
		// every recovered alert on each green run locked them all.
		db
			.update(workItems)
			.set({
				metadata: jsonWrite(workItems.metadata, ["ciRecoveredAt"], p.now),
			})
			.where(
				and(
					scope,
					sql`${jsonRead(workItems.metadata, ["ciRecoveredAt"])} IS NULL`,
				),
			),
		db
			.update(workItems)
			.set(settlementValues(p.now, "no action needed: ci_green recovery"))
			.where(and(scope, settleableObservation(db, p.now)))
			.returning({ id: workItems.id }),
	]);
}

/** The subquery bounds the mutation without binding a page of IDs or racing a prior read. */
export async function settleAgedRepositoryPushObservations(
	db: DbQueryClient,
	now: string,
	scope?: { orgId: string; ids: string[] },
) {
	const cutoff = new Date(
		Date.parse(now) - PUSH_OBSERVATION_RETENTION_HOURS * 60 * 60_000,
	).toISOString();
	const red = {
		repositoryObserver: sql`red.repository_observer`,
		metadata: sql`red.metadata`,
	};
	const candidates = db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				scope
					? and(
							eq(workItems.orgId, scope.orgId),
							anyIds(workItems.id, scope.ids),
						)
					: undefined,
				// Implied by the settleable check; stated so SQLite may use the
				// open-observation index instead of walking every Work Item.
				openObservation(db),
				settleableObservation(db, now),
				sql`${jsonRead(workItems.metadata, ["event", "kind"])} = 'push'`,
				sql`NOT (${unappliedLesson()})`,
				sql`${observationTime(sql`${workItems.createdAt}`)} < ${observationTime(sql`${cutoff}`)}`,
				sql`coalesce(${reportFlag(workItems.metadata, ["latestReport", "stillRed"])}, ${reportFlag(workItems.metadata, ["report", "stillRed"])}, 0) = 0`,
				sql`NOT EXISTS (SELECT 1 FROM work_items red WHERE red.org_id = ${workItems.orgId} AND red.project_id = ${workItems.projectId} AND ${observerFlag(db, red)} = 1 AND red.disposition IN ('proposed','accepted') AND ${jsonRead(red.metadata, ["event", "kind"])} IN ('ship_red','ci_red') AND ${jsonRead(red.metadata, ["event", "repository"])} = ${jsonRead(workItems.metadata, ["event", "repository"])} AND ${jsonRead(red.metadata, ["event", "branch"])} = ${jsonRead(workItems.metadata, ["event", "branch"])} AND ${jsonRead(red.metadata, ["event", "sha"])} = ${jsonRead(workItems.metadata, ["event", "sha"])})`,
			),
		)
		.orderBy(workItems.createdAt, workItems.id)
		.limit(100);
	return db
		.update(workItems)
		.set(
			settlementValues(
				now,
				`no action needed: push observation older than ${PUSH_OBSERVATION_RETENTION_HOURS} hours with no red follow-up`,
			),
		)
		.where(sql`${workItems.id} IN (${candidates})`)
		.returning({ id: workItems.id });
}
