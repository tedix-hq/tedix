import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { and, desc, eq, sql } from "drizzle-orm";
import { coreTable } from "../core-store/client";
import { coreStore, jsonRead, jsonWrite } from "../core-store/dialect";
import type { DbQueryClient } from "../query-client";
import {
	workItemComments as d1WorkItemComments,
	workItems as d1WorkItems,
	workItemStoredColumns as d1StoredColumns,
} from "../schema/work-items";
import { observationTime, observerFlag } from "./repository-observer";
import { selectedStoredColumns } from "./work-items/factory-state";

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

export async function recordCiFailure(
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
	const [existing] = await selectRepositoryObservation(
		db,
		input.orgId,
		input.id,
	);
	if (existing) return existing;
	const [replayed] = await db
		.select({ workItemId: comments.workItemId })
		.from(comments)
		.where(and(eq(comments.orgId, input.orgId), eq(comments.id, input.id)))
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

export function selectRepositoryObservation(
	db: DbQueryClient,
	orgId: string,
	id: string,
) {
	const workItems = coreTable(db, d1WorkItems);
	return db
		.select(selectedStoredColumns(db, d1WorkItems, d1StoredColumns))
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
