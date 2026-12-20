import type { JsonValue } from "@tedix/api-contract/schemas/common";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { and, eq, inArray, sql } from "drizzle-orm";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonType,
} from "../../core-store/dialect";
import type { DbQueryClient } from "../../query-client";
import { tediApprovalRequests as d1TediApprovalRequests } from "../../schema/approvals";
import { decisionEdges as d1DecisionEdges } from "../../schema/decision-graph";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { auditWriteTable } from "../audit-delivery/tables";
import type { ResolveKernelPolicyApprovalParams } from "./resolution-cas";

export function buildKernelPolicyAuditStatement(
	db: DbQueryClient,
	decisionId: string,
	resolvedAt: string,
	audit: ResolveKernelPolicyApprovalParams,
	resolved?: typeof d1TediApprovalRequests,
) {
	const approval = resolved ?? coreTable(db, d1TediApprovalRequests);
	const metadata = jsonParameter(db, audit.metadata);
	return db.insert(auditWriteTable(db)).select(
		db
			.select({
				id: sql<string>`${decisionId}`.as("id"),
				organizationId: approval.orgId,
				actorId: sql<string>`'policy'`.as("actor_id"),
				actorType: sql<string>`'service'`.as("actor_type"),
				action: sql<string>`'approval.approved'`.as("action"),
				resourceType: sql<string>`'approval_request'`.as("resource_type"),
				resourceId: approval.id,
				metadata: (resolved
					? sql<
							Record<string, JsonValue>
						>`${metadata} || jsonb_build_object('actionType', ${approval.actionType}, 'tediId', ${approval.tediId})`
					: sql<
							Record<string, JsonValue>
						>`json_set(${metadata}, '$.actionType', ${approval.actionType}, '$.tediId', ${approval.tediId})`
				).as("metadata"),
				timestamp: (resolved
					? sql<Date>`${resolvedAt}::timestamptz`
					: sql<Date>`${Math.floor(Date.parse(resolvedAt) / 1000)}`
				).as("timestamp"),
			})
			.from(approval)
			.where(
				resolved
					? undefined
					: and(
							eq(approval.id, audit.id),
							eq(approval.orgId, audit.organizationId),
							sql`changes() = 1`,
						),
			),
	);
}

/** On D1, follow the CAS or its conditional one-row policy audit without intervening writes. */
export function buildApprovalResolutionEdgesStatement(
	db: DbQueryClient,
	p: { id: string; resolvedAt: string; note: string },
	resolved?: typeof d1TediApprovalRequests,
) {
	const workItems = coreTable(db, d1WorkItems);
	const tediApprovalRequests =
		resolved ?? coreTable(db, d1TediApprovalRequests);
	const decisionEdges = coreTable(db, d1DecisionEdges);
	const note = containsCardSecret([p.note])
		? "Recorded decision"
		: p.note.replace(/\s+/g, " ").trim().slice(0, 280);
	const workId = sql<string>`${jsonRead(db, tediApprovalRequests.payload, ["workItemId"])}`;
	return db
		.insert(decisionEdges)
		.select(
			db
				.select({
					id: (coreStore(db) === "postgres"
						? sql<string>`gen_random_uuid()::text`
						: sql<string>`lower(hex(randomblob(16)))`
					).as("id"),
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
					${jsonType(db, tediApprovalRequests.payload, ["workItemId"])} = 'string'
					and exists (select 1 from ${workItems}
						where ${workItems.orgId} = ${tediApprovalRequests.orgId}
							and ${workItems.id} = ${workId})
				)`,
				)
				.where(
					and(
						resolved ? undefined : eq(tediApprovalRequests.id, p.id),
						inArray(tediApprovalRequests.status, ["approved", "rejected"]),
						eq(tediApprovalRequests.resolvedAt, p.resolvedAt),
						resolved ? undefined : sql`changes() = 1`,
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
				occurredAt:
					coreStore(db) === "postgres"
						? sql`least(${decisionEdges.occurredAt}, excluded.occurred_at)`
						: sql`min(${decisionEdges.occurredAt}, excluded.occurred_at)`,
				updatedAt: sql`excluded.updated_at`,
			},
		});
}
