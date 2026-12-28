import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, sql, type SQL } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { workItemStoredColumns as d1StoredColumns } from "../schema/work-items";
import {
	observationProject,
	observationTime,
	observerFlag,
} from "./repository-observer";
import { selectedStoredColumns } from "./work-items/factory-state";
import {
	appendOpenShipAlert,
	joinShipIncident,
	shipRecoveryTime,
} from "./work-items/ship-alerts";
import { jsonRead, jsonWrite } from "../core-store/pg-sql";
import { workItemComments, workItems } from "../schema-pg/tables/work";

export type ObservationInput = {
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

export function insertObservation(
	db: DbQueryClient,
	input: ObservationInput,
	sourceIntentId: string,
) {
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

export async function recordCiFailure(
	db: DbQueryClient,
	input: ObservationInput,
	key: string,
	failure: { sha: string; runUrl: string; occurredAt: string },
) {
	const columns = selectedStoredColumns(workItems, d1StoredColumns);
	const org = eq(workItems.orgId, input.orgId);
	const sourcePrefix = `repository-observer-ci:${key}`;
	const [existing] = await selectRepositoryObservation(
		db,
		input.orgId,
		input.id,
	);
	if (existing) return existing;
	const [replayed] = await db
		.select({ workItemId: workItemComments.workItemId })
		.from(workItemComments)
		.where(
			and(
				eq(workItemComments.orgId, input.orgId),
				eq(workItemComments.id, input.id),
			),
		)
		.limit(1);
	if (replayed) {
		const [original] = await selectRepositoryObservation(
			db,
			input.orgId,
			replayed.workItemId,
		);
		return original ?? null;
	}

	// The range uses adjacent punctuation in byte order, as SQLite does.
	const sourceIntentOrder = sql`${workItems.sourceIntentId} COLLATE "C"`;
	const [latest] = await db
		.select(columns)
		.from(workItems)
		.where(
			and(
				org,
				sql`${sourceIntentOrder} >= ${`${sourcePrefix}:`} AND ${sourceIntentOrder} < ${`${sourcePrefix};`}`,
			),
		)
		.orderBy(desc(workItems.createdAt), desc(workItems.id))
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
			.from(workItems)
			.where(and(org, eq(workItems.sourceIntentId, sourceIntent)))
			.limit(1);
	}
	if (!incident || incident.id === input.id) return incident ?? null;

	await db.batch([
		db
			.insert(workItemComments)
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
			.update(workItems)
			.set({
				metadata: jsonWrite(workItems.metadata, ["latestCiFailure"], failure),
				updatedAt: input.now,
			})
			.where(
				and(
					org,
					eq(workItems.id, incident.id),
					sql`${workItems.disposition} IN ('proposed','accepted')`,
					sql`${observationTime(sql`coalesce(${jsonRead(workItems.metadata, ["latestCiFailure", "occurredAt"])}, ${workItems.createdAt})`)} <= ${observationTime(sql`${failure.occurredAt}`)}`,
				),
			),
	]);
	return incident;
}

const isOpen = (row: { disposition: string }) =>
	["proposed", "accepted"].includes(row.disposition);

/**
 * One failed Ship keeps one open record: the incident Ship filed for the run,
 * else the open record of this Ship, else a new one. A failure that a release
 * closed gets a new record when the same commit fails again.
 */
export async function recordShipFailure(
	db: DbQueryClient,
	input: ObservationInput,
	failure: {
		repository: string;
		branch: string;
		surface: string;
		sha: string;
		runUrl: string;
		occurredAt: string;
	},
) {
	const columns = selectedStoredColumns(workItems, d1StoredColumns);
	const bySource = async (sourceIntentId: string) =>
		(
			await db
				.select(columns)
				.from(workItems)
				.where(
					and(
						eq(workItems.orgId, input.orgId),
						eq(workItems.sourceIntentId, sourceIntentId),
					),
				)
				.limit(1)
		)[0];
	const note = (scope: SQL | undefined) =>
		appendOpenShipAlert(db, {
			orgId: input.orgId,
			scope,
			sha: failure.sha,
			runUrl: failure.runUrl,
			now: input.now,
			metadata: { occurredAt: failure.occurredAt },
		});
	const source = `repository-observer:${input.id}`;
	let [latest] = await selectRepositoryObservation(db, input.orgId, input.id);
	while (latest && !isOpen(latest)) {
		const next = await bySource(`${source}:after:${latest.id}`);
		if (!next) break;
		latest = next;
	}
	const event = latest?.metadata?.event as
		| { kind?: string; occurredAt?: string }
		| undefined;
	if (latest && isOpen(latest) && event?.kind === "ship_red")
		return (await note(eq(workItems.id, latest.id))) ?? latest;
	const incident = await joinShipIncident(db, {
		orgId: input.orgId,
		projectId: input.projectId,
		runUrl: failure.runUrl,
		occurredAt: failure.occurredAt,
		deadline: input.deadline,
		observationId: input.id,
		metadata: input.metadata,
		now: input.now,
	});
	if (incident) return incident;
	if (latest && !isOpen(latest) && event?.kind === "ship_red") {
		// A redelivered report is the failure this record already closed on.
		const noted = latest.metadata?.latestShipFailure as
			| { occurredAt?: string }
			| undefined;
		const seen = [
			noted?.occurredAt ?? event.occurredAt ?? latest.createdAt,
			shipRecoveryTime(latest.metadata),
		];
		if (
			seen.some(
				(time) => time && Date.parse(failure.occurredAt) <= Date.parse(time),
			)
		)
			return latest;
	}
	const existing = await note(
		and(
			eq(observationProject(), input.projectId),
			sql`${observerFlag(db)} = 1`,
			sql`${jsonRead(workItems.metadata, ["event", "kind"])} = 'ship_red'`,
			sql`${jsonRead(workItems.metadata, ["event", "repository"])} = ${failure.repository}`,
			sql`${jsonRead(workItems.metadata, ["event", "branch"])} = ${failure.branch}`,
			sql`${jsonRead(workItems.metadata, ["event", "surface"])} = ${failure.surface}`,
		),
	);
	if (existing) return existing;
	if (!latest) {
		await insertObservation(db, input, source);
		return (
			(await selectRepositoryObservation(db, input.orgId, input.id))[0] ?? null
		);
	}
	if (isOpen(latest)) return latest;
	// The unique source key makes simultaneous reports choose one new record.
	const id = crypto.randomUUID();
	const again = `${source}:after:${latest.id}`;
	await insertObservation(
		db,
		{
			...input,
			id,
			metadata: {
				...input.metadata,
				...(input.metadata.targetWorkItemId === input.id
					? { targetWorkItemId: id }
					: {}),
			},
		},
		again,
	);
	return (await bySource(again)) ?? null;
}

export function selectRepositoryObservation(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	return db
		.select({
			...selectedStoredColumns(workItems, d1StoredColumns),
			projectId: observationProject().as("project_id"),
		})
		.from(workItems)
		.where(
			and(
				eq(workItems.orgId, orgId),
				eq(workItems.id, id),
				sql`${observerFlag(db)} = 1`,
			),
		)
		.limit(1);
}
