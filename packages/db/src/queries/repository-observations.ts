import { and, desc, eq, sql } from "drizzle-orm";
import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { coreTable } from "../core-store/client";
import { coreStore, jsonRead, jsonWrite } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
	workItemStoredColumns as d1StoredColumns,
} from "../schema/work-items";
import {
	observationTime,
	observerFlag,
	reportFlag,
} from "./repository-observer";
import {
	pendingObservation,
	settleableObservation,
	settlementValues,
	unappliedLesson,
} from "./repository-observer-settlement";
import { selectedStoredColumns } from "./work-items/factory-state";
import { appendOpenShipAlert } from "./work-items/ship-alerts";

type ObservationInput = {
	id: string;
	orgId: string;
	projectId: string;
	objectiveId: string | null;
	ownerTediId: string;
	title: string;
	summary: string;
	deadline: string | null;
	metadata: Record<string, JsonValue>;
	now: string;
};

/** Observation state lives on canonical Work; repeated failures add evidence there. */
export async function createRepositoryObservation(
	db: DbQueryClient,
	input: ObservationInput,
) {
	const workItems = coreTable(db, d1WorkItems);
	const shipEvent = input.metadata.event as
		| {
				kind?: string;
				repository?: string;
				branch?: string;
				surface?: string;
				sha?: string;
				evidenceUrl?: string;
				occurredAt?: string;
		  }
		| undefined;
	const incidentKey = input.metadata.ciIncidentKey;
	if (
		shipEvent?.kind === "ci_red" &&
		typeof incidentKey === "string" &&
		shipEvent.sha &&
		shipEvent.evidenceUrl
	)
		return recordCiFailure(db, input, incidentKey, {
			sha: shipEvent.sha,
			runUrl: shipEvent.evidenceUrl,
			occurredAt: shipEvent.occurredAt ?? input.now,
		});
	if (
		shipEvent?.kind === "ship_red" &&
		shipEvent.repository &&
		shipEvent.branch &&
		shipEvent.surface &&
		shipEvent.sha &&
		shipEvent.evidenceUrl
	) {
		const existing = await appendOpenShipAlert(db, {
			orgId: input.orgId,
			scope: and(
				eq(workItems.projectId, input.projectId),
				sql`${observerFlag(db)} = 1`,
				sql`${jsonRead(db, workItems.metadata, ["event", "kind"])} = 'ship_red'`,
				sql`${jsonRead(db, workItems.metadata, ["event", "repository"])} = ${shipEvent.repository}`,
				sql`${jsonRead(db, workItems.metadata, ["event", "branch"])} = ${shipEvent.branch}`,
				sql`${jsonRead(db, workItems.metadata, ["event", "surface"])} = ${shipEvent.surface}`,
			),
			sha: shipEvent.sha,
			runUrl: shipEvent.evidenceUrl,
			now: input.now,
			metadata: { occurredAt: shipEvent.occurredAt ?? input.now },
		});
		if (existing) return existing;
	}
	await insertObservation(db, input, `repository-observer:${input.id}`);
	return getRepositoryObservation(db, input.orgId, input.id);
}

function insertObservation(
	db: DbQueryClient,
	input: ObservationInput,
	sourceIntentId: string,
) {
	const workItems = coreTable(db, d1WorkItems);
	const kind =
		input.metadata.repositoryObserver === 1
			? (input.metadata.event as { kind?: string } | undefined)?.kind
			: undefined;
	const settleReason =
		kind === "push"
			? "advisory push observation"
			: kind === "ci_result"
				? "CI result recorded"
				: undefined;
	return db
		.insert(workItems)
		.values({
			id: input.id,
			orgId: input.orgId,
			projectId: input.projectId,
			objectiveId: input.objectiveId,
			title: input.title,
			description: input.summary,
			sourceIntentId,
			workKind: "stewardship",
			workClass: "objective",
			riskLevel: "medium",
			admissionSpecRevision: crypto.randomUUID(),
			disposition: settleReason ? "cancelled" : "proposed",
			cancelledAt: settleReason ? input.now : null,
			priority: input.deadline ? "high" : "low",
			accountableOwnerType: "tedi",
			accountableOwnerId: input.ownerTediId,
			stewardType: "tedi",
			stewardId: input.ownerTediId,
			deadline: input.deadline,
			metadata: settleReason
				? {
						...input.metadata,
						settleReason,
						settledAt: input.now,
					}
				: input.metadata,
			createdAt: input.now,
		})
		.onConflictDoNothing();
}

async function recordCiFailure(
	db: DbQueryClient,
	input: ObservationInput,
	key: string,
	failure: { sha: string; runUrl: string; occurredAt: string },
) {
	const items = coreTable(db, d1WorkItems);
	const comments = coreTable(db, d1WorkItemComments);
	const columns = selectedStoredColumns(db, d1WorkItems, d1StoredColumns);
	const org = eq(items.orgId, input.orgId);
	const sourcePrefix = `repository-observer-ci:${key}`;
	const existing = await getRepositoryObservation(db, input.orgId, input.id);
	if (existing) return existing;
	const [replayed] = await db
		.select({ workItemId: comments.workItemId })
		.from(comments)
		.where(and(eq(comments.orgId, input.orgId), eq(comments.id, input.id)))
		.limit(1);
	if (replayed)
		return getRepositoryObservation(db, input.orgId, replayed.workItemId);

	// The range uses adjacent punctuation in byte order, as SQLite does.
	const sourceIntentOrder =
		coreStore(db) === "postgres"
			? sql`${items.sourceIntentId} COLLATE "C"`
			: items.sourceIntentId;
	const [latest] = await db
		.select(columns)
		.from(items)
		.where(
			and(
				org,
				sql`${sourceIntentOrder} >= ${`${sourcePrefix}:`} AND ${sourceIntentOrder} < ${`${sourcePrefix};`}`,
			),
		)
		.orderBy(desc(items.createdAt), desc(items.id))
		.limit(1);
	let incident = latest;
	if (!latest || !["proposed", "accepted"].includes(latest.disposition)) {
		// The unique org/source-intent constraint makes simultaneous first
		// deliveries (or deliveries after closure) choose the same incident.
		const sourceIntent = `${sourcePrefix}:${latest?.id ?? "first"}`;
		const createdAt = latest
			? new Date(
					Math.max(Date.parse(input.now), Date.parse(latest.createdAt) + 1),
				).toISOString()
			: input.now;
		await insertObservation(
			db,
			{
				...input,
				now: createdAt,
				metadata: { ...input.metadata, latestCiFailure: failure },
			},
			sourceIntent,
		);
		[incident] = await db
			.select(columns)
			.from(items)
			.where(and(org, eq(items.sourceIntentId, sourceIntent)))
			.limit(1);
	}
	if (!incident || incident.id === input.id) return incident ?? null;

	await db.batch([
		db
			.insert(comments)
			.values({
				id: input.id,
				orgId: input.orgId,
				workItemId: incident.id,
				authorType: "system",
				authorId: "repository-observer",
				body: `${input.title} failed again at ${failure.sha}.\nRun: ${failure.runUrl}`,
				metadata: { source: "ci-failure", ...failure },
				createdAt: input.now,
			})
			.onConflictDoNothing(),
		db
			.update(items)
			.set({
				metadata: jsonWrite(db, items.metadata, ["latestCiFailure"], failure),
				updatedAt: input.now,
			})
			.where(
				and(
					org,
					eq(items.id, incident.id),
					sql`${items.disposition} IN ('proposed','accepted')`,
					sql`${observationTime(db, sql`coalesce(${jsonRead(db, items.metadata, ["latestCiFailure", "occurredAt"])}, ${items.createdAt})`)} <= ${observationTime(db, sql`${failure.occurredAt}`)}`,
				),
			),
	]);
	return incident;
}
export async function getRepositoryObservation(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const workItems = coreTable(db, d1WorkItems);
	return (
		(
			await db
				.select(selectedStoredColumns(db, d1WorkItems, d1StoredColumns))
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, orgId),
						eq(workItems.id, id),
						sql`${observerFlag(db)} = 1`,
					),
				)
				.limit(1)
		)[0] ?? null
	);
}
export async function pendingRepositoryObservations(
	db: DbQueryClient,
	orgId: string,
	projectId: string,
) {
	const workItems = coreTable(db, d1WorkItems);
	return db
		.select(selectedStoredColumns(db, d1WorkItems, d1StoredColumns))
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.projectId, projectId),
				sql`${observerFlag(db)} = 1`,
				sql`${observationReport(db)} IS NULL`,
				pendingObservation(db),
			),
		)
		.orderBy(workItems.createdAt)
		.limit(100);
}
/** Comment and diagnosis commit together; first report wins even on concurrent delivery. */
export async function reportRepositoryObservation(
	db: DbQueryClient,
	input: {
		orgId: string;
		id: string;
		workItemId: string;
		authorId: string;
		body: string;
		report: JsonValue;
		now: string;
	},
) {
	const workItems = coreTable(db, d1WorkItems);
	const workItemComments = coreTable(db, d1WorkItemComments);
	const predicate = and(
		eq(workItems.orgId, input.orgId),
		eq(workItems.id, input.id),
		sql`${observationReport(db)} IS NULL`,
	);
	return db.batch([
		db
			.insert(workItemComments)
			.values({
				id: input.id,
				orgId: input.orgId,
				workItemId: input.workItemId,
				authorType: "tedi",
				authorId: input.authorId,
				body: input.body,
				metadata: { repositoryObservationId: input.id, report: input.report },
				createdAt: input.now,
			})
			.onConflictDoNothing(),
		db
			.update(workItems)
			.set({
				metadata:
					coreStore(db) === "d1"
						? sql`json_set(${workItems.metadata}, '$.report', json((SELECT json_extract(c.metadata, '$.report') FROM work_item_comments c WHERE c.org_id = ${input.orgId} AND c.id = ${input.id})), '$.diagnosedAt', ${input.now})`
						: sql`${workItems.metadata} || jsonb_build_object('report', (SELECT c.metadata -> 'report' FROM work_item_comments c WHERE c.org_id = ${input.orgId} AND c.id = ${input.id}), 'diagnosedAt', ${input.now}::text)`,
				updatedAt: input.now,
			})
			.where(predicate),
		db
			.update(workItems)
			.set({
				metadata: jsonWrite(
					db,
					jsonWrite(db, workItems.metadata, ["latestReport"], input.report),
					["lastDiagnosedAt"],
					input.now,
				),
				updatedAt: input.now,
			})
			.where(and(eq(workItems.orgId, input.orgId), eq(workItems.id, input.id))),
		db
			.update(workItems)
			.set({
				disposition: "proposed",
				cancelledAt: null,
				version: sql`${workItems.version} + 1`,
				metadata:
					coreStore(db) === "d1"
						? sql`json_remove(${workItems.metadata}, '$.settleReason', '$.settledAt')`
						: sql`${workItems.metadata} - 'settleReason' - 'settledAt'`,
			})
			.where(
				and(
					eq(workItems.orgId, input.orgId),
					eq(workItems.id, input.id),
					sql`${workItems.disposition} = 'cancelled'`,
					sql`${jsonRead(db, workItems.metadata, ["settleReason"])} = 'advisory push observation'`,
					unappliedLesson(db),
				),
			),
		db
			.update(workItems)
			.set(
				settlementValues(
					db,
					input.now,
					sql`CASE WHEN ${jsonRead(db, workItems.metadata, ["event", "kind"])} = 'push' THEN 'push observation reported; diagnosis retained' ELSE 'no action needed: observer reported clear' END`,
				),
			)
			.where(
				and(
					eq(workItems.orgId, input.orgId),
					eq(workItems.id, input.id),
					settleableObservation(db, input.now),
					sql`NOT (${unappliedLesson(db)})`,
					sql`(${jsonRead(db, workItems.metadata, ["event", "kind"])} = 'push' OR ${reportFlag(db, workItems.metadata, ["latestReport", "stillRed"])} = 0)`,
				),
			),
	]);
}

function observationReport(db: DbQueryClient) {
	const workItems = coreTable(db, d1WorkItems);
	return coreStore(db) === "d1"
		? sql`${workItems.report}`
		: jsonRead(db, workItems.metadata, ["report"]);
}
