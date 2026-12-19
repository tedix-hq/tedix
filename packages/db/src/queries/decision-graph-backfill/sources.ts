import {
	and,
	eq,
	gt,
	inArray,
	isNotNull,
	isNull,
	type SQLWrapper,
	sql,
} from "drizzle-orm";
import { alias as sqliteAlias } from "drizzle-orm/sqlite-core";
import { alias as pgAlias } from "drizzle-orm/pg-core";
import type { DecisionGraphBackfillCursor } from "@tedix/api-contract/schemas/decision-graph-backfill";
import { coreTable } from "../../core-store/client";
import { booleanValue, coreStore, jsonRead } from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { tediApprovalRequests } from "../../schema/approvals";
import { memoryFacts } from "../../schema/memory-facts";
import { workspaceOutputIndex } from "../../schema/workspace-feed";
import { tediRationaleRecords } from "../../schema/rationale-records";
import {
	workApprovalDecisions,
	workApprovalProposals,
} from "../../schema/work-approvals";
import {
	workInteractionResponses,
	workInteractions,
} from "../../schema/work-interactions";
import { workEvidence } from "../../schema/work-evidence";
import {
	workItemComments,
	workItemRelations,
	workItems,
} from "../../schema/work-items";

const NULL_SOURCE_FIELD = sql`NULL`;

/** Every phase projects the same raw, uniquely named Source columns. */
function sourceFields(fields: {
	id: SQLWrapper;
	at: SQLWrapper;
	subjectId: SQLWrapper;
	targetId?: SQLWrapper;
	extraId?: SQLWrapper;
	data?: SQLWrapper;
}) {
	return {
		id: sql<string>`${fields.id}`.as("id"),
		at: sql<string>`${fields.at}`.as("at"),
		subjectId: sql<string | null>`${fields.subjectId}`.as("subjectId"),
		targetId: sql<string | null>`${fields.targetId ?? NULL_SOURCE_FIELD}`.as(
			"targetId",
		),
		extraId: sql<string | null>`${fields.extraId ?? NULL_SOURCE_FIELD}`.as(
			"extraId",
		),
		data: sql<string | null>`${fields.data ?? NULL_SOURCE_FIELD}`.as("data"),
	};
}

/** These scans use the existing tenant indexes and a stable primary-key cursor. */
export async function readBackfillSources(
	db: DbQueryClient,
	{ organizationId: org, phase, afterId: after }: DecisionGraphBackfillCursor,
	limit: number,
) {
	// Each statement selects unique output names and binds at most nine values.
	const alias =
		coreStore(db) === "postgres"
			? (pgAlias as unknown as typeof sqliteAlias)
			: sqliteAlias;
	const interactions = coreTable(db, workInteractions);
	const items = coreTable(db, workItems);
	const c = alias(interactions, "c");
	const w = alias(items, "w");
	const queries = {
		cards: () =>
			db
				.select(
					sourceFields({
						id: c.id,
						at: c.createdAt,
						subjectId: c.id,
						targetId: w.id,
						extraId: sql`CASE WHEN ${c.targetType}='user' THEN ${c.targetId} END`,
						data: sql`CASE WHEN ${c.status}='cancelled' THEN ${coreStore(db) === "postgres" ? sql`${c.metadata}::text` : c.metadata} END`,
					}),
				)
				.from(c)
				.leftJoin(w, and(eq(w.id, c.workItemId), eq(w.orgId, c.orgId)))
				.where(and(eq(c.orgId, org), gt(c.id, after)))
				.orderBy(c.id)
				.limit(limit),
		responses: () => {
			const r = coreTable(db, workInteractionResponses);
			return db
				.select(
					sourceFields({
						id: r.id,
						at: r.respondedAt,
						subjectId: c.id,
						targetId: w.id,
					}),
				)
				.from(r)
				.innerJoin(c, and(eq(c.id, r.interactionId), eq(c.orgId, r.orgId)))
				.leftJoin(w, and(eq(w.id, c.workItemId), eq(w.orgId, c.orgId)))
				.where(
					and(
						eq(r.orgId, org),
						gt(r.id, after),
						sql`${r.resolvesRequest}=${booleanValue(db, true)}`,
						eq(c.status, "resolved"),
						eq(r.resolvedRequestVersion, c.version),
					),
				)
				.orderBy(r.id)
				.limit(limit);
		},
		approvals: () => {
			const d = coreTable(db, workApprovalDecisions);
			const p = coreTable(db, workApprovalProposals);
			return db
				.select(
					sourceFields({
						id: d.id,
						at: d.decidedAt,
						subjectId: p.id,
						targetId: w.id,
					}),
				)
				.from(d)
				.innerJoin(p, eq(p.id, d.proposalId))
				.innerJoin(w, and(eq(w.id, p.workItemId), eq(w.orgId, p.orgId)))
				.where(
					and(
						eq(p.orgId, org),
						gt(d.id, after),
						sql`${p.status}=${d.decision}`,
					),
				)
				.orderBy(d.id)
				.limit(limit);
		},
		tedi_approvals: () => {
			const a = coreTable(db, tediApprovalRequests);
			return db
				.select(
					sourceFields({
						id: a.id,
						at: a.resolvedAt,
						subjectId: a.id,
						targetId: w.id,
					}),
				)
				.from(a)
				.leftJoin(
					w,
					and(
						sql`${w.id}=${jsonRead(db, a.payload, ["workItemId"])}`,
						eq(w.orgId, a.orgId),
					),
				)
				.where(
					and(
						eq(a.orgId, org),
						gt(a.id, after),
						inArray(a.status, ["approved", "rejected"]),
						isNotNull(a.resolvedAt),
					),
				)
				.orderBy(a.id)
				.limit(limit);
		},
		decisions: () => {
			const d = coreTable(db, tediRationaleRecords);
			return db
				.select(sourceFields({ id: d.id, at: d.createdAt, subjectId: w.id }))
				.from(d)
				.innerJoin(w, and(eq(w.id, d.workItemId), eq(w.orgId, d.orgId)))
				.where(
					and(
						eq(d.orgId, org),
						gt(d.id, after),
						eq(d.category, "decision"),
						eq(d.outcomeStatus, "success"),
					),
				)
				.orderBy(d.id)
				.limit(limit);
		},
		work_items: () =>
			db
				.select(
					sourceFields({
						id: w.id,
						at: w.createdAt,
						subjectId: w.id,
						targetId: sql`CASE WHEN ${w.accountableOwnerType}='user' THEN ${w.accountableOwnerId} END`,
					}),
				)
				.from(w)
				.where(and(eq(w.orgId, org), gt(w.id, after)))
				.orderBy(w.id)
				.limit(limit),
		relations: () => {
			const r = coreTable(db, workItemRelations);
			const a = alias(items, "a");
			const b = alias(items, "b");
			return db
				.select(
					sourceFields({
						id: r.id,
						at: r.createdAt,
						subjectId: a.id,
						targetId: b.id,
					}),
				)
				.from(r)
				.innerJoin(a, and(eq(a.id, r.fromWorkItemId), eq(a.orgId, r.orgId)))
				.innerJoin(b, and(eq(b.id, r.toWorkItemId), eq(b.orgId, r.orgId)))
				.where(
					and(eq(r.orgId, org), gt(r.id, after), eq(r.relationType, "blocks")),
				)
				.orderBy(r.id)
				.limit(limit);
		},
		comments: () => {
			const comment = alias(coreTable(db, workItemComments), "c");
			return db
				.select(
					sourceFields({
						id: comment.id,
						at: comment.createdAt,
						subjectId: w.id,
						targetId: sql`CASE WHEN ${comment.authorType}='user' THEN ${comment.authorId} END`,
					}),
				)
				.from(comment)
				.innerJoin(
					w,
					and(eq(w.id, comment.workItemId), eq(w.orgId, comment.orgId)),
				)
				.where(and(eq(comment.orgId, org), gt(comment.id, after)))
				.orderBy(comment.id)
				.limit(limit);
		},
		instructions: () => {
			const f = alias(coreTable(db, memoryFacts), "f");
			const comment = alias(coreTable(db, workItemComments), "c");
			return db
				.select(
					sourceFields({
						id: f.id,
						at: f.createdAt,
						subjectId: w.id,
						targetId: f.factType,
					}),
				)
				.from(f)
				.leftJoin(
					comment,
					and(
						eq(comment.orgId, f.organizationId),
						sql`${comment.id}=coalesce(${jsonRead(db, f.metadata, ["workCommentId"])},
     CASE WHEN substr(${f.source},1,length('work-comment://'))='work-comment://'
      THEN substr(${f.source},length('work-comment://')+1)
      WHEN substr(${f.source},1,length('work-comment:'))='work-comment:'
      THEN substr(${f.source},length('work-comment:')+1) END)`,
					),
				)
				.innerJoin(
					w,
					and(
						eq(w.orgId, f.organizationId),
						sql`${w.id}=coalesce(${jsonRead(db, f.metadata, ["workItemId"])}, CASE WHEN ${comment.authorType}='user' THEN ${comment.workItemId} END)`,
					),
				)
				.where(
					and(
						eq(f.organizationId, org),
						gt(f.id, after),
						eq(f.reviewStatus, "confirmed"),
						eq(f.usePolicy, "can_use_as_instruction"),
						eq(f.status, "active"),
						isNull(f.archivedAt),
						isNull(f.validTo),
						inArray(f.factType, ["feedback", "preference", "decision"]),
					),
				)
				.orderBy(f.id)
				.limit(limit);
		},
		evidence: () => {
			const e = coreTable(db, workEvidence);
			const target = alias(items, "target");
			const o = coreTable(db, workspaceOutputIndex);
			const position =
				coreStore(db) === "postgres"
					? (expr: SQLWrapper) => sql`strpos(${expr}, '/')`
					: (expr: SQLWrapper) => sql`instr(${expr}, '/')`;
			const targetId = sql`coalesce(${target.id},${o.outputId})`;
			return db
				.select(
					sourceFields({
						id: e.id,
						at: e.submittedAt,
						subjectId: w.id,
						targetId,
						extraId: sql`CASE WHEN ${target.id} IS NULL THEN 'output' ELSE 'work_item' END`,
					}),
				)
				.from(e)
				.innerJoin(w, and(eq(w.id, e.workItemId), eq(w.orgId, e.orgId)))
				.leftJoin(
					target,
					and(
						sql`substr(${e.uri},1,7)='work://'`,
						sql`${target.id}=substr(${e.uri},8)`,
						eq(target.orgId, e.orgId),
					),
				)
				.leftJoin(
					o,
					and(
						eq(o.organizationId, e.orgId),
						eq(o.isCurrent, 1),
						sql`substr(${e.uri},1,9)='output://'`,
						sql`${o.outputId}=CASE WHEN ${position(sql`substr(${e.uri},10)`)}>0
     THEN substr(${e.uri},10,${position(sql`substr(${e.uri},10)`)}-1) ELSE substr(${e.uri},10) END`,
					),
				)
				.where(
					and(eq(e.orgId, org), gt(e.id, after), sql`${targetId} IS NOT NULL`),
				)
				.orderBy(e.id)
				.limit(limit);
		},
	};
	return queries[phase]();
}

/** Resolve curation successors in one tenant-fenced lookup for a backfill page. */
export async function readBackfillSuccessorIds(
	db: DbQueryClient,
	organizationId: string,
	ids: string[],
) {
	if (!ids.length) return new Set<string>();
	const interactions = coreTable(db, workInteractions);
	const rows = await db
		.select({ id: interactions.id })
		.from(interactions)
		.where(
			and(
				eq(interactions.orgId, organizationId),
				// bound-params: The planner collects at most one successor ID per row of a page capped at 50.
				inArray(interactions.id, ids),
			),
		)
		.limit(50);
	return new Set(rows.map((row) => row.id));
}
