import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, sql } from "drizzle-orm";
import type { DbQueryClient } from "../query-client";
import { workItemStoredColumns as d1StoredColumns } from "../schema/work-items";
import { observationTime, observerFlag } from "./repository-observer";
import { selectedStoredColumns } from "./work-items/factory-state";
import { jsonRead, jsonWrite } from "../core-store/pg-sql";
import { workItemComments, workItems } from "../schema-pg/core";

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

export function selectRepositoryObservation(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	return db
		.select(selectedStoredColumns(workItems, d1StoredColumns))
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
