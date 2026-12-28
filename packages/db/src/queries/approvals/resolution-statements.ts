import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { and, eq, inArray, sql } from "drizzle-orm";
import { jsonParameter, jsonRead, jsonType } from "../../core-store/pg-sql";
import type { DbQueryClient } from "../../query-client";
import { auditWriteTable } from "../audit-delivery/tables";
import type { ResolveKernelPolicyApprovalParams } from "./resolution-cas";
import { decisionEdges } from "../../schema-pg/tables/memory";
import type { tediApprovalRequests as TediApprovalRequests } from "../../schema-pg/tables/tedis";
import { workItems } from "../../schema-pg/tables/work";

export function buildKernelPolicyAuditStatement(
	db: DbQueryClient,
	decisionId: string,
	resolvedAt: string,
	audit: ResolveKernelPolicyApprovalParams,
	resolved: typeof TediApprovalRequests,
) {
	const metadata = jsonParameter(audit.metadata);
	return db.insert(auditWriteTable(db)).select(
		db
			.select({
				id: sql<string>`${decisionId}`.as("id"),
				organizationId: resolved.orgId,
				actorId: sql<string>`'policy'`.as("actor_id"),
				actorType: sql<string>`'service'`.as("actor_type"),
				action: sql<string>`'approval.approved'`.as("action"),
				resourceType: sql<string>`'approval_request'`.as("resource_type"),
				resourceId: resolved.id,
				metadata: sql<
					Record<string, JsonValue>
				>`${metadata} || jsonb_build_object('actionType', ${resolved.actionType}, 'tediId', ${resolved.tediId})`.as(
					"metadata",
				),
				timestamp: sql<Date>`${resolvedAt}::timestamptz`.as("timestamp"),
			})
			.from(resolved),
	);
}

/** Both statements here select from `resolved`, the row the CAS returned. */
export function buildApprovalResolutionEdgesStatement(
	db: DbQueryClient,
	p: { id: string; resolvedAt: string; note: string },
	tediApprovalRequests: typeof TediApprovalRequests,
) {
	const note = containsCardSecret([p.note])
		? "Recorded decision"
		: p.note.replace(/\s+/g, " ").trim().slice(0, 280);
	const workId = sql<string>`${jsonRead(tediApprovalRequests.payload, ["workItemId"])}`;
	return db
		.insert(decisionEdges)
		.select(
			db
				.select({
					id: sql<string>`gen_random_uuid()::text`.as("id"),
					orgId: tediApprovalRequests.orgId,
					fromKind: sql<"deck_card" | "work_item">`edge.from_kind`.as(
						"from_kind",
					),
					fromId:
						sql<string>`case when edge.from_kind = 'work_item' then ${workId} else 'approval:' || ${tediApprovalRequests.id} end`.as(
							"from_id",
						),
					kind: sql<"card_answers" | "decided_by">`edge.kind`.as("kind"),
					toKind: sql<"decision">`'decision'`.as("to_kind"),
					toId: sql<string>`${tediApprovalRequests.id}`.as("to_id"),
					source: sql<string>`'approval_resolution'`.as("source"),
					confidence: sql<number>`1`.as("confidence"),
					evidenceRef:
						sql<string>`'approval:' || ${tediApprovalRequests.id}`.as(
							"evidence_ref",
						),
					note: sql<string>`${note}`.as("note"),
					occurredAt: sql<string>`${p.resolvedAt}`.as("occurred_at"),
					createdAt: sql<string>`${p.resolvedAt}`.as("created_at"),
					updatedAt: sql<string>`${p.resolvedAt}`.as("updated_at"),
				})
				.from(tediApprovalRequests)
				.innerJoin(
					sql`(select 'deck_card' as from_kind, 'card_answers' as kind
					union all select 'deck_card', 'decided_by'
					union all select 'work_item', 'decided_by') edge`,
					sql`edge.from_kind = 'deck_card' or (
					${jsonType(tediApprovalRequests.payload, ["workItemId"])} = 'string'
					and exists (select 1 from ${workItems}
						where ${workItems.orgId} = ${tediApprovalRequests.orgId}
							and ${workItems.id} = ${workId})
				)`,
				)
				.where(
					and(
						inArray(tediApprovalRequests.status, ["approved", "rejected"]),
						eq(tediApprovalRequests.resolvedAt, p.resolvedAt),
					),
				),
		)
		.onConflictDoUpdate({
			target: [
				decisionEdges.orgId,
				decisionEdges.fromId,
				decisionEdges.fromKind,
				decisionEdges.kind,
				decisionEdges.toId,
				decisionEdges.toKind,
			],
			set: {
				source: sql`excluded.source`,
				confidence: sql`excluded.confidence`,
				evidenceRef: sql`excluded.evidence_ref`,
				note: sql`excluded.note`,
				occurredAt: sql`least(${decisionEdges.occurredAt}, excluded.occurred_at)`,
				updatedAt: sql`excluded.updated_at`,
			},
		});
}
