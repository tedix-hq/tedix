import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { type SQL, type SQLWrapper, and, eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import {
	coreStore,
	jsonParameter,
	jsonRead,
	jsonWrite,
} from "../../core-store/dialect";
import {
	type TediApprovalRequest,
	tediApprovalRequests as d1TediApprovalRequests,
	approvalRequestStoredColumns,
} from "../../schema/approvals";
import { decisionEdges as d1DecisionEdges } from "../../schema/decision-graph";
import { auditWriteTable } from "../audit-delivery/tables";
import { selectedStoredColumns } from "../work-items/factory-state";
import {
	buildApprovalResolutionEdgesStatement,
	buildKernelPolicyAuditStatement,
} from "./resolution-statements";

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
				coreTable(db, d1TediApprovalRequests),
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
				coreTable(db, d1TediApprovalRequests),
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
