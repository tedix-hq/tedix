import { and, desc, eq } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { anyIds } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { projects } from "../../schema/projects";
import { workAdmissions } from "../../schema/work-factory";
import { workItems } from "../../schema/work-items";
import type {
	WorkRecordLinkOwners,
	WorkRecordSource,
} from "../durable-sqlite/organization-work-record-rpc";
import {
	byId,
	readComments,
	readRelations,
	readSources,
	readWakes,
	type WorkRecordScope,
} from "./organization-record-sections";

async function readIdentity(db: DbQueryClient, p: WorkRecordScope) {
	const work = coreTable(db, workItems);
	const admissions = coreTable(db, workAdmissions);
	const [item] = await db
		.select({
			id: work.id,
			orgId: work.orgId,
			createdAt: work.createdAt,
			version: work.version,
			title: work.title,
			disposition: work.disposition,
			workKind: work.workKind,
			priority: work.priority,
			projectId: work.projectId,
			parentWorkItemId: work.parentWorkItemId,
			accountableOwnerType: work.accountableOwnerType,
			accountableOwnerId: work.accountableOwnerId,
			executorType: work.executorType,
			executorId: work.executorId,
			dispatchState: work.dispatchState,
			startAt: work.startAt,
		})
		.from(work)
		.where(and(eq(work.orgId, p.orgId), eq(work.id, p.workItemId)))
		.limit(1);
	if (!item) return null;
	const [admission] = await db
		.select({
			id: admissions.id,
			workItemVersion: admissions.workItemVersion,
			decision: admissions.decision,
			executorType: admissions.executorType,
			executorId: admissions.executorId,
			decidedAt: admissions.decidedAt,
		})
		.from(admissions)
		.where(
			and(
				eq(admissions.orgId, p.orgId),
				eq(admissions.workItemId, p.workItemId),
			),
		)
		.orderBy(desc(admissions.decidedAt), desc(admissions.id))
		.limit(1);
	return { ...item, admission: admission ?? null };
}

/**
 * One Work Item's identity, comments, wakes, relations and sources as the
 * shared store has them now. Its live blockers are the same-organization
 * `blocks` relations into it that the readiness rule holds now, the answer
 * `listActiveWorkItemBlockers` gives; that query searches the organization's
 * whole relation index, this one only the Work Item's own edges.
 */
export async function readWorkRecordSource(
	db: DbQueryClient,
	p: WorkRecordScope,
): Promise<WorkRecordSource | null> {
	const identity = await readIdentity(db, p);
	if (!identity) return null;
	const [comments, wakes, related, attached] = await Promise.all([
		readComments(db, p),
		readWakes(db, p),
		readRelations(db, p),
		readSources(db, p),
	]);
	return {
		identity,
		comments,
		wakes,
		relations: related.relations,
		sources: attached.sources,
		blockedBy: related.relations
			.filter(
				(row) =>
					row.toWorkItemId === p.workItemId &&
					row.relationType === "blocks" &&
					row.blocking,
			)
			.map((row) => row.fromWorkItemId)
			.sort(),
		denied: [...related.denied, ...attached.denied].sort(byId),
	};
}

/** The owning organization of each Work Item and project a restore links to. */
export async function readWorkRecordLinkOwners(
	db: DbQueryClient,
	ids: { workItemIds: string[]; projectIds: string[] },
): Promise<WorkRecordLinkOwners> {
	const items = coreTable(db, workItems);
	const owners = coreTable(db, projects);
	const [workRows, projectRows] = await Promise.all([
		ids.workItemIds.length
			? db
					.select({ id: items.id, orgId: items.orgId })
					.from(items)
					.where(anyIds(db, items.id, ids.workItemIds))
			: [],
		ids.projectIds.length
			? db
					.select({ id: owners.id, orgId: owners.orgId })
					.from(owners)
					.where(anyIds(db, owners.id, ids.projectIds))
			: [],
	]);
	return {
		workItems: Object.fromEntries(workRows.map((row) => [row.id, row.orgId])),
		projects: Object.fromEntries(projectRows.map((row) => [row.id, row.orgId])),
	};
}
