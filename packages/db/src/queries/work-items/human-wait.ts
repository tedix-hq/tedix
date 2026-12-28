import { auditWriteTable } from "../audit-delivery/tables";
import { interactionAuditTime } from "./interaction-store";
import { jsonParameter } from "../../core-store/pg-sql";
import {
	type workItems as pgWorkItems,
	workItemRelations,
	workItems,
} from "../../schema-pg/tables/work";
import { workInteractions } from "../../schema-pg/tables/work-interactions";
import { anyIds, jsonRead } from "../../core-store/pg-sql";

import {
	and,
	eq,
	exists,
	gt,
	inArray,
	isNull,
	ne,
	not,
	or,
	sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { DbQueryClient } from "../../query-client";
import { dependencyBlocks } from "./dependency-readiness";
import { LANE_FAILURE_DECISION_SOURCE } from "./lane-failure-decisions";

import { checkOwnerEvidence } from "./run-block-waits";
import { checkPrerequisiteDecisionClass } from "./run-block";
import { checkPrerequisiteSubject } from "@tedix/api-contract/utils/request-outlives-work";
type HumanRequest =
	| typeof workInteractions
	| ReturnType<typeof alias<typeof workInteractions, "human_request">>;

// Only the Check's own system question can be replaced by evidence.
export function metPrerequisite(q: HumanRequest) {
	const m = q.metadata;
	return sql<boolean>`(
			${q.kind}='question' AND ${q.source}='work-run-block' AND ${q.creatorType}='system' AND ${q.creatorId}='tedix'
			AND ${workItems.metadata}#>>'{runBlock,kind}'='person'
			AND ${workItems.metadata}#>>'{runBlock,version}'=${workItems.version}::text
			AND ${workItems.metadata}#>>'{runBlock,interactionId}'=${q.id}
			AND ${workItems.reviewOfWorkItemId} IS NOT NULL
			AND (${q.subject}=${checkPrerequisiteSubject} OR ${m}->>'checkPrerequisite'='true')
			AND ${m}#>>'{triage,ownerClass}' IS NULL
			AND NOT (${m} ?| array['protected','secureAction','approvalOperation','localImport'])
			AND coalesce(${m}->>'schema','') <> 'tedix.outbound.v1'
			AND coalesce(${m}->>'riskLevel','') NOT IN ('high','critical')
			AND coalesce(${m}->'protectedEffects','[]'::jsonb)='[]'::jsonb
			AND (${m}->'decisionDeck' IS NULL OR (
			${m}#>>'{decisionDeck,classId}'=${checkPrerequisiteDecisionClass}
			AND ${m}#>>'{decisionDeck,kind}'='decision'
			AND ${m}#>'{decisionDeck,protectedEffects}'='[]'::jsonb))
			AND ${checkOwnerEvidence()}) IS TRUE`;
}

export function cancelMetPrerequisite(
	db: DbQueryClient,
	orgId: string,
	workItemId: string,
	at: string,
) {
	const q = workInteractions;
	const fence = crypto.randomUUID();
	return [
		db
			.update(q)
			.set({
				status: "cancelled",
				cancelledAt: at,
				version: sql`${q.version}+1`,
				resolutionFence: fence,
			})
			.where(
				and(
					eq(q.orgId, orgId),
					eq(q.status, "open"),
					eq(q.source, "work-run-block"),
					sql`EXISTS (SELECT 1 FROM ${workItems} WHERE ${workItems.orgId}=${q.orgId}
			AND ${workItems.id}=${q.workItemId} AND ${workItemId} IN (${workItems.id},${workItems.reviewOfWorkItemId})
			AND ${metPrerequisite(q)})`,
				),
			),
		db.insert(auditWriteTable(db)).select(
			db
				.select({
					id: sql<string>`${fence} || ':' || ${q.id}`.as("id"),
					organizationId: q.orgId,
					actorId: sql<string>`'tedix'`.as("actor_id"),
					actorType: sql<string>`'service'`.as("actor_type"),
					action: sql<string>`'decision.superseded'`.as("action"),
					resourceType: sql<string>`'work_interaction'`.as("resource_type"),
					resourceId: q.id,
					metadata:
						sql<string>`${jsonParameter({ reason: "owner_evidence_added", note: "The owner added evidence. This Check no longer needs an answer." })}`.as(
							"metadata",
						),
					timestamp: sql<number>`${interactionAuditTime(db, at)}`.as(
						"timestamp",
					),
				})
				.from(q)
				.where(and(eq(q.orgId, orgId), eq(q.resolutionFence, fence))),
		),
	] as const;
}

export function isReviewWork(db: object) {
	return sql<boolean>`(
		${workItems.reviewOfWorkItemId} IS NOT NULL
		OR COALESCE(${jsonRead(workItems.metadata, ["reviewStep"])}, '') IN ('check', 'fix')
	)`;
}

/** Canonical requests hold every executor, independently of local run receipts. */
export function workHasUnresolvedHumanInteraction(
	db: DbQueryClient,
	now: string,
) {
	const request = alias(workInteractions, "human_request");
	return sql<boolean>`${exists(
		db
			.select({ one: sql`1` })
			.from(request)
			.where(humanInteractionBlocksWork(db, workItems, request, now)),
	)}`;
}

function humanInteractionBlocksWork(
	db: DbQueryClient,
	workItems: typeof pgWorkItems,
	request: HumanRequest,
	now: string,
) {
	const source = sql`coalesce(${request.source}, '')`;
	return and(
		eq(request.orgId, workItems.orgId),
		eq(request.workItemId, workItems.id),
		eq(request.targetType, "user").inlineParams(),
		inArray(request.kind, ["question", "input", "handoff"]).inlineParams(),
		eq(request.status, "open").inlineParams(),
		// The Attempt limit already gates this Work version.
		not(
			and(
				eq(source, LANE_FAILURE_DECISION_SOURCE),
				eq(request.creatorType, "system"),
			)!,
		).inlineParams(),
		or(
			ne(source, "work-run-block").inlineParams(),
			and(
				not(metPrerequisite(request)),
				eq(
					request.id,
					jsonRead(workItems.metadata, ["runBlock", "interactionId"]),
				),
				eq(jsonRead(workItems.metadata, ["runBlock", "kind"]), sql`'person'`),
				eq(
					jsonRead(workItems.metadata, ["runBlock", "version"], "number"),
					workItems.version,
				),
			),
		),
		not(
			and(isReviewWork(db), eq(source, "deadline-decisions").inlineParams())!,
		),
		or(isNull(request.expiresAt), gt(request.expiresAt, now)),
	);
}

/** The accepted Work held by each request, directly or through an active blocks edge. */
export async function listWorkBlockedByInteractions(
	db: DbQueryClient,
	orgId: string,
	interactionIds: readonly string[],
	now: string,
) {
	const blocked = new Map<string, Map<string, { id: string; title: string }>>();
	if (!interactionIds.length) return blocked;

	const request = workInteractions;
	const work = workItems;
	const edge = workItemRelations;
	const dependent = alias(work, "blocked_work");
	const rows = await db
		.select({
			interactionId: sql<string>`${request.id}`.as("interaction_id"),
			sourceId: sql<string>`${work.id}`.as("source_work_id"),
			sourceTitle: sql<string>`${work.title}`.as("source_work_title"),
			sourceDisposition: work.disposition,
			dependentId: sql<string | null>`${dependent.id}`.as("dependent_work_id"),
			dependentTitle: sql<string | null>`${dependent.title}`.as(
				"dependent_work_title",
			),
		})
		// Seek by inbox request and source Work. SQLite otherwise favors the broader org indexes.
		.from(request)
		.innerJoin(work, humanInteractionBlocksWork(db, work, request, now))
		.leftJoin(
			edge,
			and(
				eq(edge.orgId, work.orgId),
				eq(edge.fromWorkItemId, work.id),
				eq(edge.relationType, "blocks"),
				dependencyBlocks(
					db,
					{
						orgId: edge.orgId,
						fromId: edge.fromWorkItemId,
						toId: edge.toWorkItemId,
						metadata: edge.metadata,
					},
					work,
				),
			),
		)
		.leftJoin(
			dependent,
			and(
				eq(dependent.orgId, edge.orgId),
				eq(dependent.id, edge.toWorkItemId),
				eq(dependent.disposition, "accepted"),
			),
		)
		.where(and(eq(request.orgId, orgId), anyIds(request.id, interactionIds)))
		.orderBy(dependent.title, dependent.id);
	for (const row of rows) {
		let items = blocked.get(row.interactionId);
		if (!items) {
			items = new Map();
			blocked.set(row.interactionId, items);
		}
		if (row.sourceDisposition === "accepted")
			items.set(row.sourceId, { id: row.sourceId, title: row.sourceTitle });
		if (row.dependentId !== null && row.dependentTitle !== null)
			items.set(row.dependentId, {
				id: row.dependentId,
				title: row.dependentTitle,
			});
	}
	return blocked;
}

export const HUMAN_WAIT_DETAIL =
	"Waiting on a person's answer to an open request";
