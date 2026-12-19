import { and, eq, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import type { DbQueryClient } from "../../query-client";
import type { WorkCaseStage } from "../../schema/work-case-status";
import {
	workCaseItems as d1WorkCaseItems,
	workCases as d1WorkCases,
	type WorkCase,
} from "../../schema/work-cases";
import { workItems as d1WorkItems } from "../../schema/work-items";
import type { CreateWorkCaseParams, UpdateWorkCaseParams } from "./case-inputs";
import {
	WorkControlError,
	requireActivePrincipal,
	requireProject,
	requireWorkCase,
	workCaseColumns,
} from "./factory-validation";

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
