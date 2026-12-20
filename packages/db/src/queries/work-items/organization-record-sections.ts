import { and, asc, eq, gt, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	byteOrderedText,
	coreStore,
	sqliteIndexHint,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { projects } from "../../schema/projects";
import { workInteractions } from "../../schema/work-interactions";
import { workItemSources } from "../../schema/work-item-sources";
import { commitmentWakeOutbox } from "../../schema/commitment-wake-outbox";
import { workEvents } from "../../schema/work-events";
import {
	workItemComments,
	workItemRelations,
	workItems,
} from "../../schema/work-items";
import type {
	WorkRecordComment,
	WorkRecordDenied,
	WorkRecordRelation,
	WorkRecordSourceRef,
	WorkRecordWake,
} from "../durable-sqlite/organization-work-record-rpc";
import { dependencyBlocks } from "./dependency-readiness";

/** Rows read per query; history has no length limit. */
const PAGE = 200;

export type WorkRecordScope = { orgId: string; workItemId: string };

export async function readComments(db: DbQueryClient, p: WorkRecordScope) {
	const comments = coreTable(db, workItemComments);
	// Without this SQLite may choose the organization index and visit every
	// comment the organization has; the Work Item index holds only this one's.
	const sameOrg =
		coreStore(db) === "d1"
			? sql`${sqliteIndexHint(db, comments.orgId)} = ${p.orgId}`
			: eq(comments.orgId, p.orgId);
	const rows: WorkRecordComment[] = [];
	let after: { createdAt: string; id: string } | undefined;
	for (;;) {
		const page = await db
			.select({
				id: comments.id,
				workItemId: comments.workItemId,
				authorType: comments.authorType,
				authorId: comments.authorId,
				body: comments.body,
				metadata: comments.metadata,
				createdAt: comments.createdAt,
			})
			.from(comments)
			.where(
				and(
					sameOrg,
					eq(comments.workItemId, p.workItemId),
					after
						? or(
								gt(comments.createdAt, after.createdAt),
								and(
									eq(comments.createdAt, after.createdAt),
									gt(comments.id, after.id),
								),
							)
						: undefined,
				),
			)
			.orderBy(asc(comments.createdAt), asc(comments.id))
			.limit(PAGE);
		for (const row of page) rows.push({ ...row, metadata: row.metadata ?? {} });
		if (page.length < PAGE) return rows;
		after = page.at(-1)!;
	}
}

/**
 * Wake rows keyed as the outbox triggers key them: `work_item:<id>:…`,
 * `work_event:<event id>:<occurred at>` and `interaction:<request id>:…`.
 * Each query starts from this Work Item's own rows and reaches the outbox
 * through its primary key, so no query visits another organization's wakes.
 */
export async function readWakes(db: DbQueryClient, p: WorkRecordScope) {
	const outbox = coreTable(db, commitmentWakeOutbox);
	const events = coreTable(db, workEvents);
	const requests = coreTable(db, workInteractions);
	const columns = {
		id: outbox.id,
		sourceKind: outbox.sourceKind,
		sourceId: outbox.sourceId,
		dueAt: outbox.dueAt,
		completedAt: outbox.completedAt,
	};
	const id = byteOrderedText(db, outbox.id);
	const rows: WorkRecordWake[] = [];
	const collect = async (
		page: (after: string) => Promise<Omit<WorkRecordWake, "workItemId">[]>,
	) => {
		let after = "";
		for (;;) {
			const found = await page(after);
			for (const row of found) rows.push({ ...row, workItemId: p.workItemId });
			if (found.length < PAGE) return;
			after = found.at(-1)!.id;
		}
	};
	const prefix = `work_item:${p.workItemId}:`;
	await collect((after) =>
		db
			.select(columns)
			.from(outbox)
			.where(
				and(
					eq(outbox.orgId, p.orgId),
					sql`${id} > ${after > prefix ? after : prefix}`,
					sql`${id} < ${`work_item:${p.workItemId};`}`,
				),
			)
			.orderBy(asc(outbox.id))
			.limit(PAGE),
	);
	await collect((after) =>
		db
			.select(columns)
			.from(events)
			.innerJoin(
				outbox,
				sql`${outbox.id} = 'work_event:' || ${events.id} || ':' || ${events.occurredAt}`,
			)
			.where(
				and(
					eq(events.orgId, p.orgId),
					eq(events.workItemId, p.workItemId),
					eq(outbox.orgId, p.orgId),
					sql`${id} > ${after}`,
				),
			)
			.orderBy(asc(outbox.id))
			.limit(PAGE),
	);
	await collect((after) =>
		db
			.select(columns)
			.from(requests)
			.innerJoin(
				outbox,
				sql`${id} > ('interaction:' || ${requests.id} || ':') AND ${id} < ('interaction:' || ${requests.id} || ';')`,
			)
			.where(
				and(
					eq(requests.orgId, p.orgId),
					eq(requests.workItemId, p.workItemId),
					eq(outbox.orgId, p.orgId),
					sql`${id} > ${after}`,
				),
			)
			.orderBy(asc(outbox.id))
			.limit(PAGE),
	);
	return rows.sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

export const byId = <T extends { id: string }>(a: T, b: T) =>
	a.id < b.id ? -1 : a.id > b.id ? 1 : 0;

/**
 * Relations that start or end at this Work Item, whatever organization the
 * row names, so a link to another organization is reported, not hidden. A
 * relation is copied only when the row and both endpoints belong to this
 * organization, the same join every readiness query uses.
 */
export async function readRelations(db: DbQueryClient, p: WorkRecordScope) {
	const relations = coreTable(db, workItemRelations);
	const blocker = coreTable(db, workItems);
	const columns = {
		id: relations.id,
		orgId: relations.orgId,
		fromWorkItemId: relations.fromWorkItemId,
		toWorkItemId: relations.toWorkItemId,
		relationType: relations.relationType,
		metadata: relations.metadata,
		createdAt: relations.createdAt,
		fromOrgId: blocker.orgId,
		toOrgId: sql<
			string | null
		>`(SELECT dependent.org_id FROM ${blocker} dependent WHERE dependent.id = ${relations.toWorkItemId})`,
		blocking:
			sql<number>`CASE WHEN ${relations.relationType} = 'blocks' AND ${dependencyBlocks(
				db,
				{
					orgId: relations.orgId,
					fromId: relations.fromWorkItemId,
					toId: relations.toWorkItemId,
					metadata: relations.metadata,
				},
				blocker,
			)} THEN 1 ELSE 0 END`.mapWith(Number),
	};
	const copied: WorkRecordRelation[] = [];
	const denied: WorkRecordDenied[] = [];
	for (const end of [relations.fromWorkItemId, relations.toWorkItemId]) {
		let after = "";
		for (;;) {
			const page = await db
				.select(columns)
				.from(relations)
				.leftJoin(blocker, eq(blocker.id, relations.fromWorkItemId))
				.where(and(eq(end, p.workItemId), gt(relations.id, after)))
				.orderBy(asc(relations.id))
				.limit(PAGE);
			for (const { orgId, fromOrgId, toOrgId, blocking, ...row } of page) {
				if (orgId !== p.orgId || fromOrgId !== p.orgId || toOrgId !== p.orgId)
					denied.push({ kind: "relation", id: row.id });
				else
					copied.push({
						...row,
						metadata: row.metadata ?? {},
						blocking: blocking === 1,
					});
			}
			if (page.length < PAGE) break;
			after = page.at(-1)!.id;
		}
	}
	return { relations: copied.sort(byId), denied };
}

/**
 * Sources this organization attached to the Work Item. One whose project
 * belongs to another organization is reported, not copied.
 */
export async function readSources(db: DbQueryClient, p: WorkRecordScope) {
	const sources = coreTable(db, workItemSources);
	const owners = coreTable(db, projects);
	const copied: WorkRecordSourceRef[] = [];
	const denied: WorkRecordDenied[] = [];
	let after = "";
	for (;;) {
		const page = await db
			.select({
				id: sources.id,
				projectId: sources.projectId,
				provider: sources.provider,
				externalId: sources.externalId,
				kind: sources.kind,
				externalUrl: sources.externalUrl,
				title: sources.title,
				contentHash: sources.contentHash,
				state: sources.state,
				lastCheckedAt: sources.lastCheckedAt,
				lastChangedAt: sources.lastChangedAt,
				missingSinceAt: sources.missingSinceAt,
				tombstonedAt: sources.tombstonedAt,
				attributedTo: sources.attributedTo,
				metadata: sources.metadata,
				createdAt: sources.createdAt,
				updatedAt: sources.updatedAt,
				projectOrgId: sql<
					string | null
				>`(SELECT owner.org_id FROM ${owners} owner WHERE owner.id = ${sources.projectId})`,
			})
			.from(sources)
			.where(
				and(
					eq(sources.orgId, p.orgId),
					eq(sources.workItemId, p.workItemId),
					gt(sources.id, after),
				),
			)
			.orderBy(asc(sources.id))
			.limit(PAGE);
		for (const { projectOrgId, ...row } of page) {
			if (row.projectId !== null && projectOrgId !== p.orgId)
				denied.push({ kind: "source", id: row.id });
			else
				copied.push({
					...row,
					workItemId: p.workItemId,
					metadata: row.metadata ?? {},
				});
		}
		if (page.length < PAGE) return { sources: copied, denied };
		after = page.at(-1)!.id;
	}
}
