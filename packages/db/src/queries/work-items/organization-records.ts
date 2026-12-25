import { workAdmissions, workItems } from "../../schema-pg/core";
import { and, desc, eq } from "drizzle-orm";
import type { DbQueryClient } from "../../query-client";
import type { WorkRecordSource } from "../durable-sqlite/organization-work-record-rpc";
import {
	byId,
	readComments,
	readRelations,
	readSources,
	readWakes,
	type WorkRecordScope,
} from "./organization-record-sections";

async function readIdentity(db: DbQueryClient, p: WorkRecordScope) {
	const work = workItems;
	const admissions = workAdmissions;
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
