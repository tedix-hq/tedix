import { and, asc, desc, eq, gt, or, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import { byteOrderedText, coreStore } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { workAdmissions, workInteractions } from "../../schema/work-factory";
import {
	commitmentWakeOutbox,
	workEvents,
	workItemComments,
	workItems,
} from "../../schema/work-items";
import type {
	WorkRecordComment,
	WorkRecordSource,
	WorkRecordWake,
} from "../durable-sqlite/organization-work-record-rpc";

/** Rows read per query; history has no length limit. */
const PAGE = 200;

type Scope = { orgId: string; workItemId: string };

async function readIdentity(db: DbQueryClient, p: Scope) {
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

async function readComments(db: DbQueryClient, p: Scope) {
	const comments = coreTable(db, workItemComments);
	// Without this SQLite may choose the organization index and visit every
	// comment the organization has; the Work Item index holds only this one's.
	const sameOrg =
		coreStore(db) === "d1"
			? sql`+${comments.orgId} = ${p.orgId}`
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
async function readWakes(db: DbQueryClient, p: Scope) {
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

/** One Work Item's identity, comments and wakes as the shared store has them now. */
export async function readWorkRecordSource(
	db: DbQueryClient,
	p: Scope,
): Promise<WorkRecordSource | null> {
	const identity = await readIdentity(db, p);
	if (!identity) return null;
	const [comments, wakes] = await Promise.all([
		readComments(db, p),
		readWakes(db, p),
	]);
	return { identity, comments, wakes };
}
