import { coreTable } from "../../core-store/client";
import { anyIds, jsonRead, jsonType } from "../../core-store/dialect";

import type { JsonValue } from "@tedix/api-contract/schemas/common";
import {
	and,
	asc,
	count,
	desc,
	eq,
	exists,
	gt,
	inArray,
	lt,
	or,
	sql,
} from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import { workAttempts as d1WorkAttempts } from "../../schema/work-attempts";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { prefixedColumns } from "../../utils/select";
import {
	workCaseItems as d1WorkCaseItems,
	workCases as d1WorkCases,
	type WorkCase,
} from "../../schema/work-cases";
import { type WorkCaseStage } from "../../schema/work-case-status";
import {
	WorkControlError,
	requireActivePrincipal,
	requireProject,
	requireWorkCase,
	requireWorkItem,
	workCaseColumns,
	workCaseObjective,
} from "./factory-validation";
import { lifecycleEventInsert } from "@tedix/db/queries/work-items/work-item-lifecycle-statements";
import type { WorkActor } from "./factory-state";

export interface CreateWorkCaseParams {
	id: string;
	orgId: string;
	projectId?: string | null;
	objectiveId?: string | null;
	title: string;
	description?: string | null;
	kind: string;
	stage?: WorkCaseStage;
	accountableOwnerType: "user" | "tedi" | "system";
	accountableOwnerId: string;
	openedAt: string;
	targetResolutionAt?: string | null;
	proofRef?: string | null;
	metadata?: Record<string, JsonValue>;
	now: string;
}
export async function createWorkCase(
	db: DbQueryClient,
	p: CreateWorkCaseParams,
): Promise<WorkCase> {
	const workCases = coreTable(db, d1WorkCases);
	const project = p.projectId
		? await requireProject(db, p.orgId, p.projectId)
		: undefined;
	if (project && p.objectiveId && p.objectiveId !== project.objectiveId)
		throw new WorkControlError(
			"CONFLICT",
			"An epic's goal must match its project's goal",
		);
	await requireActivePrincipal(db, {
		orgId: p.orgId,
		type: p.accountableOwnerType,
		id: p.accountableOwnerId,
	});
	return (
		await db
			.insert(workCases)
			.values({
				id: p.id,
				orgId: p.orgId,
				projectId: p.projectId,
				objectiveId: project ? project.objectiveId : p.objectiveId,
				title: p.title,
				description: p.description,
				kind: p.kind,
				stage: p.stage ?? "investigating",
				accountableOwnerType: p.accountableOwnerType,
				accountableOwnerId: p.accountableOwnerId,
				openedAt: p.openedAt,
				targetResolutionAt: p.targetResolutionAt,
				proofRef: p.proofRef,
				metadata: p.metadata ?? {},
				createdAt: p.now,
				updatedAt: null,
			})
			.returning(workCaseColumns(db))
	)[0]!;
}

export interface UpdateWorkCaseParams {
	orgId: string;
	caseId: string;
	expectedVersion: number;
	title?: string;
	description?: string | null;
	kind?: string;
	accountableOwnerType?: "user" | "tedi" | "system";
	accountableOwnerId?: string;
	targetResolutionAt?: string | null;
	proofRef?: string | null;
	stage?: WorkCaseStage;
	metadata?: Record<string, JsonValue>;
	now: string;
}
export async function updateWorkCase(
	db: DbQueryClient,
	p: UpdateWorkCaseParams,
): Promise<WorkCase> {
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const workCases = coreTable(db, d1WorkCases);
	const workItems = coreTable(db, d1WorkItems);
	const prior = await requireWorkCase(db, p.orgId, p.caseId);
	const ownerType = p.accountableOwnerType ?? prior.accountableOwnerType;
	const ownerId = p.accountableOwnerId ?? prior.accountableOwnerId;
	await requireActivePrincipal(db, {
		orgId: p.orgId,
		type: ownerType,
		id: ownerId,
	});
	if (prior.stage === "closed" && p.stage !== "closed" && p.stage !== undefined)
		throw new WorkControlError(
			"INVALID_TRANSITION",
			"Closed cases cannot transition",
		);
	const stage = p.stage ?? prior.stage;
	if (stage === "closed") {
		const openItems = await db
			.select({ id: workCaseItems.workItemId })
			.from(workCaseItems)
			.innerJoin(
				workItems,
				and(
					eq(workItems.id, workCaseItems.workItemId),
					eq(workItems.orgId, workCaseItems.orgId),
				),
			)
			.where(
				and(
					eq(workCaseItems.orgId, p.orgId),
					eq(workCaseItems.caseId, p.caseId),
					inArray(workItems.disposition, ["proposed", "accepted"]),
				),
			)
			.limit(1);
		if (openItems[0])
			throw new WorkControlError(
				"INVALID_TRANSITION",
				"Case has non-terminal Work Items",
			);
	}
	const row = (
		await db
			.update(workCases)
			.set({
				title: p.title,
				description: p.description,
				kind: p.kind,
				accountableOwnerType: ownerType,
				accountableOwnerId: ownerId,
				targetResolutionAt: p.targetResolutionAt,
				proofRef: p.proofRef,
				stage,
				metadata: p.metadata,
				closedAt:
					stage === "closed" ? (prior.closedAt ?? p.now) : prior.closedAt,
				updatedAt: p.now,
				version: sql`${workCases.version} + 1`,
			})
			.where(
				and(
					eq(workCases.orgId, p.orgId),
					eq(workCases.id, p.caseId),
					eq(workCases.version, p.expectedVersion),
				),
			)
			.returning(workCaseColumns(db))
	)[0];
	if (!row) throw new WorkControlError("CONFLICT", "Case version changed");
	return row;
}

const WORK_CASE_REOPEN_DAYS = 30;

export async function reopenWorkCase(
	db: DbQueryClient,
	p: {
		orgId: string;
		caseId: string;
		expectedVersion: number;
		stage: Exclude<WorkCaseStage, "closed">;
		now: string;
	},
): Promise<WorkCase> {
	const workCases = coreTable(db, d1WorkCases);
	await requireWorkCase(db, p.orgId, p.caseId);
	const cutoff = new Date(
		Date.parse(p.now) - WORK_CASE_REOPEN_DAYS * 86_400_000,
	).toISOString();
	const [row] = await db
		.update(workCases)
		.set({
			stage: p.stage,
			closedAt: null,
			updatedAt: p.now,
			version: sql`${workCases.version} + 1`,
		})
		.where(
			and(
				eq(workCases.orgId, p.orgId),
				eq(workCases.id, p.caseId),
				eq(workCases.version, p.expectedVersion),
				eq(workCases.stage, "closed"),
				sql`${workCases.closedAt} >= ${cutoff} and ${workCases.closedAt} <= ${p.now}`,
			),
		)
		.returning(workCaseColumns(db));
	if (!row)
		throw new WorkControlError(
			"CONFLICT",
			"Epic changed, is not closed, or is outside the 30-day reopen period",
		);
	return row;
}

export async function moveWorkCase(
	db: DbQueryClient,
	p: {
		orgId: string;
		caseId: string;
		projectId: string;
		expectedVersion: number;
		now: string;
	},
): Promise<WorkCase> {
	const workCases = coreTable(db, d1WorkCases);
	await requireWorkCase(db, p.orgId, p.caseId);
	const project = await requireProject(db, p.orgId, p.projectId);
	if (project.status === "archived" || project.archivedAt)
		throw new WorkControlError(
			"INVALID_TRANSITION",
			"Restore the destination project before moving an epic into it",
		);
	const [row] = await db
		.update(workCases)
		.set({
			projectId: project.id,
			objectiveId: project.objectiveId,
			updatedAt: p.now,
			version: sql`${workCases.version} + 1`,
		})
		.where(
			and(
				eq(workCases.orgId, p.orgId),
				eq(workCases.id, p.caseId),
				eq(workCases.version, p.expectedVersion),
			),
		)
		.returning(workCaseColumns(db));
	if (!row) throw new WorkControlError("CONFLICT", "Epic version changed");
	return row;
}

export interface WorkCaseNote {
	id: string;
	caseId: string;
	authorType: "user" | "tedi" | "system" | "external_agent";
	authorId: string | null;
	body: string;
	createdAt: string;
}

const WORK_CASE_NOTE_LIMIT = 200;

/** Epic comments, oldest first. Epics are not Work Items, so they live on the epic row. */
export function workCaseNotes(workCase: WorkCase): WorkCaseNote[] {
	const notes = workCase.metadata?.notes;
	return Array.isArray(notes) ? (notes as unknown as WorkCaseNote[]) : [];
}

/** Append a comment to an epic behind its version fence, keeping the newest 200. */
export async function addWorkCaseNote(
	db: DbQueryClient,
	p: {
		orgId: string;
		caseId: string;
		note: Omit<WorkCaseNote, "caseId">;
	},
): Promise<WorkCaseNote> {
	const workCases = coreTable(db, d1WorkCases);
	const prior = await requireWorkCase(db, p.orgId, p.caseId);
	const note: WorkCaseNote = { ...p.note, caseId: p.caseId };
	const notes = [...workCaseNotes(prior), note].slice(-WORK_CASE_NOTE_LIMIT);
	const row = (
		await db
			.update(workCases)
			.set({
				metadata: { ...prior.metadata, notes: notes as unknown as JsonValue },
				updatedAt: note.createdAt,
				version: sql`${workCases.version} + 1`,
			})
			.where(
				and(
					eq(workCases.orgId, p.orgId),
					eq(workCases.id, p.caseId),
					eq(workCases.version, prior.version),
				),
			)
			.returning({ id: workCases.id })
	)[0];
	if (!row) throw new WorkControlError("CONFLICT", "Epic version changed");
	return note;
}

export async function getWorkCase(
	db: DbQueryClient,
	p: { orgId: string; caseId: string },
) {
	return requireWorkCase(db, p.orgId, p.caseId);
}

export async function getProjectWorkGroup(
	db: DbQueryClient,
	p: { orgId: string; projectId: string; epicId: string },
) {
	const cases = coreTable(db, d1WorkCases);
	const [group] = await db
		.select({ id: cases.id, title: cases.title, stage: cases.stage })
		.from(cases)
		.where(
			and(
				eq(cases.orgId, p.orgId),
				eq(cases.projectId, p.projectId),
				eq(cases.id, p.epicId),
			),
		)
		.limit(1);
	return group;
}

export async function listWorkCases(
	db: DbQueryClient,
	p: {
		orgId: string;
		projectId?: string;
		stages?: WorkCaseStage[];
		cursor?: { createdAt: string; id: string };
		limit?: number;
	},
) {
	const workCases = coreTable(db, d1WorkCases);
	const limit = Math.min(Math.max(1, Math.trunc(p.limit ?? 50)), 100);
	const scope = and(
		eq(workCases.orgId, p.orgId),
		p.projectId ? eq(workCases.projectId, p.projectId) : undefined,
		// bound-params: stages is a closed five-value Work Case stage enum
		p.stages?.length ? inArray(workCases.stage, p.stages) : undefined,
	);
	const page = db
		.select(workCaseColumns(db))
		.from(workCases)
		.where(
			and(
				scope,
				p.cursor
					? or(
							lt(workCases.createdAt, p.cursor.createdAt),
							and(
								eq(workCases.createdAt, p.cursor.createdAt),
								lt(workCases.id, p.cursor.id),
							),
						)
					: undefined,
			),
		)
		.orderBy(desc(workCases.createdAt), desc(workCases.id))
		.limit(limit + 1);
	const [rows, totals] =
		p.projectId && !p.cursor
			? await db.batch([
					page,
					db.select({ total: count() }).from(workCases).where(scope),
				])
			: [await page];
	const data = rows.slice(0, limit),
		last = data.at(-1);
	return {
		data,
		total: totals?.[0]?.total,
		nextCursor:
			rows.length > limit && last
				? { createdAt: last.createdAt, id: last.id }
				: null,
	};
}

/** Linked Work Item counts for a page of epics. */
export async function countWorkCaseItems(
	db: DbQueryClient,
	p: { orgId: string; caseIds: string[] },
): Promise<
	Map<
		string,
		{
			openItemCount: number;
			finishedItemCount: number;
			cancelledItemCount: number;
		}
	>
> {
	if (!p.caseIds.length) return new Map();
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const workItems = coreTable(db, d1WorkItems);
	const rows = await db
		.select({
			caseId: workCaseItems.caseId,
			openItemCount:
				sql<number>`count(*) filter (where ${inArray(workItems.disposition, ["proposed", "accepted"])})`
					.mapWith(Number)
					.as("open_item_count"),
			finishedItemCount:
				sql<number>`count(*) filter (where ${eq(workItems.disposition, "completed")})`
					.mapWith(Number)
					.as("finished_item_count"),
			cancelledItemCount:
				sql<number>`count(*) filter (where ${eq(workItems.disposition, "cancelled")})`
					.mapWith(Number)
					.as("cancelled_item_count"),
		})
		.from(workCaseItems)
		.innerJoin(
			workItems,
			and(
				eq(workItems.id, workCaseItems.workItemId),
				eq(workItems.orgId, workCaseItems.orgId),
			),
		)
		.where(
			and(
				eq(workCaseItems.orgId, p.orgId),
				anyIds(db, workCaseItems.caseId, p.caseIds),
			),
		)
		.groupBy(workCaseItems.caseId);
	return new Map(rows.map(({ caseId, ...counts }) => [caseId, counts]));
}

/** Aggregate attempts across all linked Work, independent of attachment paging. */
export async function summarizeWorkCaseRunCost(
	db: DbQueryClient,
	p: { orgId: string; caseId: string },
) {
	const links = coreTable(db, d1WorkCaseItems);
	const attempts = coreTable(db, d1WorkAttempts);
	const metadata = attempts.metadata;
	const estimate = (...path: string[]) => {
		const value = jsonRead(db, metadata, path, "number");
		return sql`CASE WHEN ${jsonType(db, metadata, path)} = 'number'
			AND ${value} BETWEEN 0 AND ${Number.MAX_VALUE} THEN ${value} END`;
	};
	// Match the Work Item cost display, including legacy estimates and unknown zeroes.
	const metricsCost = estimate("runnerMetrics", "estimatedCostUsd");
	const basis = jsonRead(db, metadata, ["runnerMetrics", "costBasis"]);
	const cost = sql`coalesce(
		CASE WHEN ${basis} = 'unknown' AND ${metricsCost} = 0 THEN NULL ELSE ${metricsCost} END,
		${estimate("runnerTelemetry", "estimatedCostUsd")},
		${estimate("estimatedCostUsd")}
	)`;
	const [summary] = await db
		.select({
			totalUsd: sql<number | null>`sum(1.0 * ${cost})`
				.mapWith(Number)
				.as("total_usd"),
			runs: sql<number>`count(*)`.mapWith(Number).as("runs"),
			unreported: sql<number>`count(*) - count(${cost})`
				.mapWith(Number)
				.as("unreported"),
		})
		.from(links)
		.innerJoin(
			attempts,
			and(
				eq(attempts.orgId, links.orgId),
				eq(attempts.workItemId, links.workItemId),
			),
		)
		.where(and(eq(links.orgId, p.orgId), eq(links.caseId, p.caseId)));
	return summary!;
}

export async function listWorkCasesForWorkItem(
	db: DbQueryClient,
	p: { orgId: string; workItemId: string },
): Promise<WorkCase[]> {
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const workCases = coreTable(db, d1WorkCases);
	const rows = await db
		.select({
			workCase: {
				...prefixedColumns(workCases, "work_case"),
				objectiveId: workCaseObjective(db).as("work_case_objective_id"),
			},
		})
		.from(workCaseItems)
		.innerJoin(
			workCases,
			and(
				eq(workCases.id, workCaseItems.caseId),
				eq(workCases.orgId, workCaseItems.orgId),
			),
		)
		.where(
			and(
				eq(workCaseItems.orgId, p.orgId),
				eq(workCaseItems.workItemId, p.workItemId),
			),
		)
		.orderBy(desc(workCases.createdAt), desc(workCases.id))
		.limit(100);
	return rows.map((row) => row.workCase);
}

export function listWorkItemEpicMemberships(
	db: DbQueryClient,
	orgId: string,
	workItemIds: readonly string[],
) {
	const links = coreTable(db, d1WorkCaseItems);
	const epics = coreTable(db, d1WorkCases);
	return db
		.select({ workItemId: links.workItemId, id: epics.id, title: epics.title })
		.from(links)
		.innerJoin(
			epics,
			and(eq(epics.id, links.caseId), eq(epics.orgId, links.orgId)),
		)
		.where(
			and(eq(links.orgId, orgId), anyIds(db, links.workItemId, workItemIds)),
		);
}

export async function linkWorkItemToCase(
	db: DbQueryClient,
	p: {
		id: string;
		orgId: string;
		caseId: string;
		workItemId: string;
		rationale?: string | null;
		discoveredAt: string;
	},
) {
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	await Promise.all([
		requireWorkCase(db, p.orgId, p.caseId),
		requireWorkItem(db, p.orgId, p.workItemId),
	]);
	return (await db.insert(workCaseItems).values(p).returning())[0]!;
}
/**
 * Undo for `linkWorkItemToCase`. Removes only the membership link; the Work
 * Item, its evidence and history stay. The removed link (rationale and
 * discovery time) is kept in an appended `work.case_detached` event, so the
 * link can be re-attached as it was.
 */
export async function detachWorkItemFromCase(
	db: DbQueryClient,
	p: {
		orgId: string;
		caseId: string;
		workItemId: string;
		actor: WorkActor;
		now: string;
	},
) {
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const [, item] = await Promise.all([
		requireWorkCase(db, p.orgId, p.caseId),
		requireWorkItem(db, p.orgId, p.workItemId),
	]);
	const link = (
		await db
			.select()
			.from(workCaseItems)
			.where(
				and(
					eq(workCaseItems.orgId, p.orgId),
					eq(workCaseItems.caseId, p.caseId),
					eq(workCaseItems.workItemId, p.workItemId),
				),
			)
			.limit(1)
	)[0];
	if (!link)
		throw new WorkControlError(
			"NOT_FOUND",
			`Work Item ${p.workItemId} is not attached to epic ${p.caseId}`,
		);
	const storeWorkItems = coreTable(db, d1WorkItems);
	const [, deleted] = await db.batch([
		lifecycleEventInsert(db, {
			orgId: p.orgId,
			workItemId: p.workItemId,
			disposition: item.disposition,
			expectedVersion: item.version,
			eventType: "work.case_detached",
			actor: p.actor,
			occurredAt: p.now,
			payload: {
				caseId: p.caseId,
				linkId: link.id,
				rationale: link.rationale,
				discoveredAt: link.discoveredAt,
			},
		}),
		db
			.delete(workCaseItems)
			.where(
				and(
					eq(workCaseItems.id, link.id),
					exists(
						db
							.select({ id: storeWorkItems.id })
							.from(storeWorkItems)
							.where(
								and(
									eq(storeWorkItems.orgId, p.orgId),
									eq(storeWorkItems.id, p.workItemId),
									eq(storeWorkItems.disposition, item.disposition),
									eq(storeWorkItems.version, item.version),
								),
							),
					),
				),
			)
			.returning({ id: workCaseItems.id }),
	]);
	if (deleted.length === 0)
		throw new WorkControlError("CONFLICT", "Work Item version changed");
	return link;
}
export async function listWorkCaseItems(
	db: DbQueryClient,
	p: { orgId: string; caseId: string; cursor?: string; limit?: number },
) {
	const workCaseItems = coreTable(db, d1WorkCaseItems);
	const limit = Math.min(Math.max(1, Math.trunc(p.limit ?? 100)), 500);
	const rows = await db
		.select()
		.from(workCaseItems)
		.where(
			and(
				eq(workCaseItems.orgId, p.orgId),
				eq(workCaseItems.caseId, p.caseId),
				p.cursor ? gt(workCaseItems.id, p.cursor) : undefined,
			),
		)
		.orderBy(asc(workCaseItems.id))
		.limit(limit + 1);
	const data = rows.slice(0, limit);
	return { data, nextCursor: rows.length > limit ? data.at(-1)!.id : null };
}
