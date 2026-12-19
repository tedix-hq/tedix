import { and, eq, sql, type SQL } from "drizzle-orm";
import { RepositoryEventSchema } from "@tedix/api-contract/schemas/repository-observer";
import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import { coreTable } from "../core-store/client";
import { anyIds, coreStore, jsonRead, jsonWrite } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import { workAttempts as d1WorkAttempts } from "../schema/work-attempts";
import { workItems as d1WorkItems } from "../schema/work-items";
import {
	observationTime,
	observerFlag,
	openObservation,
	reportFlag,
} from "./repository-observer";
import { recordObservedWorkDeployments } from "./work-items/events";
import { openProductionVerificationPass } from "./work-items/production-verification-sweep";
import { releaseWorkDeployBlocks } from "./work-items/deploy-blocks";
import {
	settleShipStepAlerts,
	shipRunRepository,
} from "./work-items/ship-alerts";

const PUSH_OBSERVATION_RETENTION_HOURS = 24;

export function unappliedLesson(db: DbQueryClient) {
	const workItems = coreTable(db, d1WorkItems);
	return coreStore(db) === "d1"
		? sql`EXISTS (SELECT 1 FROM json_each(${workItems.metadata}, '$.latestReport.lessons') lesson WHERE json_extract(lesson.value, '$.verdict') = 'not_applied')`
		: sql`EXISTS (SELECT 1 FROM jsonb_array_elements(coalesce(${jsonRead(db, workItems.metadata, ["latestReport", "lessons"], "json")}, '[]'::jsonb)) lesson(value) WHERE lesson.value ->> 'verdict' = 'not_applied')`;
}

/** Settled advisory records can still receive bounded reviews for one day. */
export function pendingObservation(db: DbQueryClient) {
	const workItems = coreTable(db, d1WorkItems);
	return sql`(${workItems.disposition} IN ('proposed','accepted') OR (${workItems.disposition} = 'cancelled' AND ${jsonRead(db, workItems.metadata, ["settleReason"])} = 'advisory push observation' AND ${observationTime(db, sql`${workItems.createdAt}`)} >= ${observationTime(db, sql`${new Date(Date.now() - 24 * 60 * 60_000).toISOString()}`)}))`;
}

export function settleableObservation(db: DbQueryClient, now: string) {
	const workItems = coreTable(db, d1WorkItems);
	const workAttempts = coreTable(db, d1WorkAttempts);
	return and(
		sql`${observerFlag(db)} = 1`,
		sql`${workItems.disposition} IN ('proposed','accepted')`,
		sql`NOT EXISTS (SELECT 1 FROM ${workAttempts} active_attempt WHERE active_attempt.org_id = ${workItems.orgId} AND active_attempt.work_item_id = ${workItems.id} AND active_attempt.runtime_state IN ('queued','running','waiting','retrying') AND (active_attempt.expires_at IS NULL OR active_attempt.expires_at > ${now}))`,
	);
}
export function settlementValues(
	db: DbQueryClient,
	now: string,
	reason: string | SQL,
) {
	const workItems = coreTable(db, d1WorkItems);
	return {
		disposition: "cancelled" as const,
		cancelledAt: now,
		updatedAt: now,
		version: sql`${workItems.version} + 1`,
		metadata:
			coreStore(db) === "d1"
				? sql`json_set(${workItems.metadata}, '$.settleReason', ${reason}, '$.settledAt', ${now})`
				: sql`${workItems.metadata} || jsonb_build_object('settleReason', ${reason}::text, 'settledAt', ${now}::text)`,
	};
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
		/** Deploy-blocker commits this green deploy contains, besides sha itself. */
		liveCommits?: readonly string[];
		occurredAt?: string;
		evidenceUrl?: string;
		shipRepository?: string;
		green?: boolean;
		recoveredSteps?: string[];
		/** The push record of `sha`; it keeps the latest Ship result per surface. */
		pushObservationId?: string;
		now: string;
	},
) {
	const workItems = coreTable(db, d1WorkItems);
	if (p.pushObservationId && p.green !== undefined) {
		const [push] = await db
			.update(workItems)
			.set({
				metadata: jsonWrite(
					db,
					workItems.metadata,
					["shipResults", p.surface],
					{
						green: p.green,
						occurredAt: p.occurredAt ?? p.now,
						evidenceUrl: p.evidenceUrl ?? null,
					},
				),
			})
			.where(
				and(
					eq(workItems.orgId, p.orgId),
					eq(workItems.projectId, p.projectId),
					eq(workItems.id, p.pushObservationId),
					sql`${jsonRead(db, workItems.metadata, ["event", "kind"])} = 'push'`,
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
	if (
		p.evidenceUrl &&
		p.shipRepository &&
		shipRunRepository(p.evidenceUrl) === p.shipRepository
	)
		await settleShipStepAlerts(db, {
			orgId: p.orgId,
			runUrl: p.evidenceUrl,
			all: p.green !== false && p.surface === "all",
			steps: p.recoveredSteps ?? [p.surface],
			occurredAt: p.occurredAt,
			now: p.now,
		});
	if (p.green === false) return [];
	await releaseWorkDeployBlocks(db, {
		orgId: p.orgId,
		surface: p.surface,
		now: p.now,
		liveCommits: [...(p.sha ? [p.sha] : []), ...(p.liveCommits ?? [])],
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
	return db
		.update(workItems)
		.set(settlementValues(db, p.now, "no action needed: ship_green recovery"))
		.where(
			and(
				eq(workItems.orgId, p.orgId),
				eq(workItems.projectId, p.projectId),
				sql`${jsonRead(db, workItems.metadata, ["event", "kind"])}='ship_red'`,
				sql`${jsonRead(db, workItems.metadata, ["event", "repository"])}=${p.repository}`,
				sql`${jsonRead(db, workItems.metadata, ["event", "branch"])}=${p.branch}`,
				sql`${jsonRead(db, workItems.metadata, ["event", "surface"])}=${p.surface}`,
				sql`${observationTime(db, sql`coalesce(${jsonRead(db, workItems.metadata, ["latestShipFailure", "occurredAt"])}, ${jsonRead(db, workItems.metadata, ["event", "occurredAt"])}, ${workItems.createdAt})`)} <= ${observationTime(db, sql`${p.occurredAt ?? p.now}`)}`,
				settleableObservation(db, p.now),
			),
		)
		.returning({ id: workItems.id });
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
	const workItems = coreTable(db, d1WorkItems);
	const scope = and(
		eq(workItems.orgId, p.orgId),
		eq(workItems.projectId, p.projectId),
		sql`${observerFlag(db)}=1`,
		sql`${jsonRead(db, workItems.metadata, ["event", "kind"])}='ci_red'`,
		sql`${jsonRead(db, workItems.metadata, ["event", "repository"])}=${p.repository}`,
		sql`${jsonRead(db, workItems.metadata, ["event", "branch"])}=${p.branch}`,
		sql`${jsonRead(db, workItems.metadata, ["event", "surface"])}=${p.surface}`,
		sql`${observationTime(db, sql`coalesce(${jsonRead(db, workItems.metadata, ["latestCiFailure", "occurredAt"])}, ${jsonRead(db, workItems.metadata, ["event", "occurredAt"])}, ${workItems.createdAt})`)} <= ${observationTime(db, sql`${p.occurredAt ?? p.now}`)}`,
	);
	return db.batch([
		// Active attempts keep their lifecycle, but their late reports cannot reopen alerts.
		// Stamp each alert once: readers only test presence, and re-stamping
		// every recovered alert on each green run held the D1 writer for
		// about a second per run.
		db
			.update(workItems)
			.set({
				metadata: jsonWrite(db, workItems.metadata, ["ciRecoveredAt"], p.now),
			})
			.where(
				and(
					scope,
					sql`${jsonRead(db, workItems.metadata, ["ciRecoveredAt"])} IS NULL`,
				),
			),
		db
			.update(workItems)
			.set(settlementValues(db, p.now, "no action needed: ci_green recovery"))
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
	const workItems = coreTable(db, d1WorkItems);
	const cutoff = new Date(
		Date.parse(now) - PUSH_OBSERVATION_RETENTION_HOURS * 60 * 60_000,
	).toISOString();
	const candidates = db
		.select({ id: workItems.id })
		.from(workItems)
		.where(
			and(
				scope
					? and(
							eq(workItems.orgId, scope.orgId),
							anyIds(db, workItems.id, scope.ids),
						)
					: undefined,
				// Implied by the settleable check; stated so SQLite may use the
				// open-observation index instead of walking every Work Item.
				openObservation(db),
				settleableObservation(db, now),
				sql`${jsonRead(db, workItems.metadata, ["event", "kind"])} = 'push'`,
				sql`NOT (${unappliedLesson(db)})`,
				sql`${observationTime(db, sql`${workItems.createdAt}`)} < ${observationTime(db, sql`${cutoff}`)}`,
				sql`coalesce(${reportFlag(db, workItems.metadata, ["latestReport", "stillRed"])}, ${reportFlag(db, workItems.metadata, ["report", "stillRed"])}, 0) = 0`,
				sql`NOT EXISTS (SELECT 1 FROM work_items red WHERE red.org_id = ${workItems.orgId} AND red.project_id = ${workItems.projectId} AND ${coreStore(db) === "d1" ? sql`red.repository_observer` : jsonRead(db, sql`red.metadata`, ["repositoryObserver"], "number")} = 1 AND red.disposition IN ('proposed','accepted') AND ${jsonRead(db, sql`red.metadata`, ["event", "kind"])} IN ('ship_red','ci_red') AND ${jsonRead(db, sql`red.metadata`, ["event", "repository"])} = ${jsonRead(db, workItems.metadata, ["event", "repository"])} AND ${jsonRead(db, sql`red.metadata`, ["event", "branch"])} = ${jsonRead(db, workItems.metadata, ["event", "branch"])} AND ${jsonRead(db, sql`red.metadata`, ["event", "sha"])} = ${jsonRead(db, workItems.metadata, ["event", "sha"])})`,
			),
		)
		.orderBy(workItems.createdAt, workItems.id)
		.limit(100);
	return db
		.update(workItems)
		.set(
			settlementValues(
				db,
				now,
				`no action needed: push observation older than ${PUSH_OBSERVATION_RETENTION_HOURS} hours with no red follow-up`,
			),
		)
		.where(sql`${workItems.id} IN (${candidates})`)
		.returning({ id: workItems.id });
}
