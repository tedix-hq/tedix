import type { JsonValue } from "@tedix/api-contract/schemas/common";
import type { DelegatedApprovalReceiptSchema } from "@tedix/api-contract/schemas/delegated-approvals";
import { type SQL, type SQLWrapper, and, sql } from "drizzle-orm";
import type { z } from "zod";
import type { DbClient } from "../../client";
import { jsonParameter, jsonWrite } from "../../core-store/pg-sql";
import { decisionEdges } from "../../schema-pg/tables/memory";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import {
	type TediApprovalRequest,
	approvalRequestStoredColumns,
} from "../../schema/approvals";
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
	const approvedPayload =
		params.status === "approved"
			? jsonWrite(
					params.payload
						? jsonParameter(params.payload)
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
							jsonWrite(
								jsonWrite(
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
			selectedStoredColumns(tediApprovalRequests, approvalRequestStoredColumns),
		);
	return resolvePostgresApproval(db, update, params, resolution, policyAudit);
}

/** RETURNING fences dependent writes to this CAS, including same-time retries. */
async function resolvePostgresApproval(
	db: DbClient,
	update: SQLWrapper,
	params: ResolveApprovalRequestParams,
	p: ApprovalResolution,
	policyAudit?: ResolveKernelPolicyApprovalParams,
) {
	const resolved = db
		.$with(
			"resolved",
			selectedStoredColumns(tediApprovalRequests, approvalRequestStoredColumns),
		)
		.as(update.getSQL());
	const recordedEdges = db.$with("recorded_edges", { id: decisionEdges.id }).as(
		buildApprovalResolutionEdgesStatement(
			db,
			{ id: p.id, resolvedAt: p.resolvedAt, note: p.note },
			resolved as unknown as typeof tediApprovalRequests,
		)
			.returning({ id: decisionEdges.id })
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
						resolved as unknown as typeof tediApprovalRequests,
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
										metadata: jsonParameter({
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
