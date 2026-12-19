import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { containsCardSecret } from "@tedix/api-contract/utils/card-secrets";
import { type SQL, type SQLWrapper, and, eq, inArray, sql } from "drizzle-orm";
import type { z } from "zod";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonRead,
	jsonWrite,
	jsonParameter,
	jsonType,
} from "../../core-store/dialect";
import {
	type TediApprovalRequest,
	tediApprovalRequests as d1TediApprovalRequests,
	approvalRequestStoredColumns,
} from "../../schema/approvals";
import { decisionEdges as d1DecisionEdges } from "../../schema/decision-graph";
import { workItems as d1WorkItems } from "../../schema/work-items";
import { auditWriteTable } from "../audit-delivery/tables";
import { selectedStoredColumns } from "../work-items/factory-state";

export interface ResolveApprovalRequestParams {
	/** Authenticated by the resolution adapter, never inferred from resolvedBy. */
	policyDecider?: { type: "user" | "tedi"; id: string };
	status: "approved" | "rejected" | "cancelled";
	resolvedBy: string;
	resolution?: string;
	/**
	 * Approver-edited payload, written in the same pending→approved update so
	 * the executor only ever sees the approved input.
	 */
	payload?: Record<string, JsonValue>;
	expectedProposal?: Pick<TediApprovalRequest, "orgId" | "payload">;
	machineWriteScope?: "once" | "grant";
	delegatedApproval?: z.infer<typeof DelegatedApprovalReceiptSchema>;
}

export interface ResolveKernelPolicyApprovalParams {
	id: string;
	organizationId: string;
	resolution: string;
	metadata: Record<string, JsonValue>;
}

interface ApprovalResolution {
	id: string;
	decisionId: string;
	resolvedAt: string;
	note: string;
}

export async function executeApprovalResolutionCas(
	db: DbClient,
	params: ResolveApprovalRequestParams,
	resolution: ApprovalResolution,
	conditions: SQL[],
	policyRevision: number | undefined,
	policyAudit?: ResolveKernelPolicyApprovalParams,
): Promise<TediApprovalRequest | undefined> {
	const { id, decisionId, resolvedAt } = resolution;
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const approvedPayload =
		params.status === "approved"
			? jsonWrite(
					db,
					params.payload
						? jsonParameter(db, params.payload)
						: tediApprovalRequests.payload,
					["approvalPolicyRevision"],
					policyRevision!,
				)
			: undefined;
	const update = db
		.update(tediApprovalRequests)
		.set({
			status: params.status,
			resolvedBy: params.resolvedBy,
			resolvedAt,
			resolution: params.resolution ?? null,
			...(approvedPayload
				? {
						payload: params.machineWriteScope
							? jsonWrite(
									db,
									approvedPayload,
									["approvalScope"],
									params.machineWriteScope,
								)
							: approvedPayload,
					}
				: {}),
			...(params.delegatedApproval
				? {
						payload: jsonWrite(
							db,
							jsonWrite(
								db,
								jsonWrite(
									db,
									tediApprovalRequests.payload,
									["delegatedApproval"],
									params.delegatedApproval,
								),
								["delegatedDecisionId"],
								decisionId,
							),
							["delegatedDecisionStatus"],
							params.status,
						),
					}
				: {}),
		})
		.where(and(...conditions))
		.returning(
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		);
	if (coreStore(db) === "postgres") {
		return resolvePostgresApproval(db, update, params, resolution, policyAudit);
	}
	const edges =
		params.status === "cancelled"
			? []
			: [buildApprovalResolutionEdgesStatement(db, resolution)];
	if (policyAudit) {
		const [rows] = await db.batch([
			update,
			buildKernelPolicyAuditStatement(db, decisionId, resolvedAt, policyAudit),
			...edges,
		]);
		return rows[0];
	}
	const results = params.delegatedApproval
		? (
				await db.batch([
					update,
					...edges,
					db.insert(auditWriteTable(db)).select(
						db
							.select({
								id: sql<string>`${decisionId}`.as("id"),
								organizationId: tediApprovalRequests.orgId,
								actorId: sql<string>`${params.delegatedApproval.actorId}`.as(
									"actor_id",
								),
								actorType:
									sql<string>`${params.delegatedApproval.actorType}`.as(
										"actor_type",
									),
								action: sql<string>`'approval_request.delegated_decision'`.as(
									"action",
								),
								resourceType: sql<string>`'approval_request'`.as(
									"resource_type",
								),
								resourceId: tediApprovalRequests.id,
								metadata: sql<
									Record<string, JsonValue>
								>`${JSON.stringify({ status: params.status, receipt: params.delegatedApproval })}`.as(
									"metadata",
								),
								timestamp:
									sql<Date>`${Math.floor(Date.parse(resolvedAt) / 1000)}`.as(
										"timestamp",
									),
							})
							.from(tediApprovalRequests)
							.where(
								and(
									eq(tediApprovalRequests.id, id),
									sql`${jsonRead(db, tediApprovalRequests.payload, ["delegatedDecisionId"])}=${decisionId}`,
								),
							),
					),
				])
			)[0]
		: (await db.batch([update, ...edges]))[0];
	return results[0];
}

/** RETURNING fences dependent writes to this CAS, including same-time retries. */
async function resolvePostgresApproval(
	db: DbClient,
	update: SQLWrapper,
	params: ResolveApprovalRequestParams,
	p: ApprovalResolution,
	policyAudit?: ResolveKernelPolicyApprovalParams,
) {
	const table = coreTable(db, d1TediApprovalRequests);
	const edges = coreTable(db, d1DecisionEdges);
	const resolved = db
		.$with(
			"resolved",
			selectedStoredColumns(
				db,
				d1TediApprovalRequests,
				approvalRequestStoredColumns,
			),
		)
		.as(update.getSQL());
	const recordedEdges = db.$with("recorded_edges", { id: edges.id }).as(
		buildApprovalResolutionEdgesStatement(
			db,
			{ id: p.id, resolvedAt: p.resolvedAt, note: p.note },
			resolved as unknown as typeof d1TediApprovalRequests,
		)
			.returning({ id: edges.id })
			.getSQL(),
	);
	const auditTable = auditWriteTable(db);
	const audited = policyAudit
		? [
				db.$with("audited", { id: auditTable.id }).as(
					buildKernelPolicyAuditStatement(
						db,
						p.decisionId,
						p.resolvedAt,
						policyAudit,
						resolved as unknown as typeof d1TediApprovalRequests,
					)
						.returning({ id: auditTable.id })
						.getSQL(),
				),
			]
		: params.delegatedApproval
			? [
					db.$with("audited", { id: auditTable.id }).as(
						db
							.insert(auditTable)
							.select(
								db
									.select({
										id: sql<string>`${p.decisionId}`.as("id"),
										organizationId: resolved.orgId,
										actorId:
											sql<string>`${params.delegatedApproval.actorId}`.as(
												"actor_id",
											),
										actorType:
											sql<string>`${params.delegatedApproval.actorType}`.as(
												"actor_type",
											),
										action:
											sql<string>`'approval_request.delegated_decision'`.as(
												"action",
											),
										resourceType: sql<string>`'approval_request'`.as(
											"resource_type",
										),
										resourceId: resolved.id,
										metadata: jsonParameter(db, {
											status: params.status,
											receipt: params.delegatedApproval,
										}).as("metadata"),
										timestamp: sql<Date>`${p.resolvedAt}::timestamptz`.as(
											"timestamp",
										),
									})
									.from(resolved),
							)
							.returning({ id: auditTable.id })
							.getSQL(),
					),
				]
			: [];
	const [rows] = await db.batch([
		db
			.with(resolved, recordedEdges, ...audited)
			.select()
			.from(resolved),
	]);
	return rows[0];
}

function buildKernelPolicyAuditStatement(
	db: DbClient,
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
function buildApprovalResolutionEdgesStatement(
	db: DbClient,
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
