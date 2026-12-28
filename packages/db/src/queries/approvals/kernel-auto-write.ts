import { announceApprovalChange } from "../../core-store/work-change";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { jsonParameter, jsonRead, jsonWrite } from "../../core-store/pg-sql";
import { kernelRuntimeRuns } from "../../schema-pg/tables/kernel";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import { approvalRequestStoredColumns } from "../../schema/approvals";
import {
	buildInsertAuditEventStatement,
	type InsertAuditEventParams,
} from "../audit/write";
import type { KernelRuntimeRunUpdate } from "../kernel-runtime-runs";
import {
	approvalPolicyRevisionFence,
	evaluateRuntimeApprovalPolicy,
	getOrganizationApprovalPolicy,
} from "../os-approval-rules";
import { selectedStoredColumns } from "../work-items/factory-state";
import type { CreateApprovalRequestParams } from "./create";

export interface AdmitKernelAutoWriteParams {
	approval: CreateApprovalRequestParams;
	requestedAudit: InsertAuditEventParams;
	approvedAudit: InsertAuditEventParams;
	runId: string;
	metadata: KernelRuntimeRunUpdate["metadata"];
	resolvedAt: string;
	resolution: string;
}

export async function admitKernelAutoWrite(
	db: DbClient,
	input: AdmitKernelAutoWriteParams,
): Promise<boolean> {
	const policy = await getOrganizationApprovalPolicy(db, input.approval.orgId);
	if (
		!evaluateRuntimeApprovalPolicy(policy, input.approval)
			.automaticApprovalAllowed
	)
		return false;
	if (input.approval.expiresAt <= input.resolvedAt)
		throw new Error("Auto approval expired before execution");
	// A strict approval PK insert is the replay fence. Never ignore a collision:
	// the whole batch must roll back before the caller can execute anything.
	const [, , , runs] = await db.batch([
		buildInsertAuditEventStatement(db, input.requestedAudit).statement,
		buildInsertAuditEventStatement(db, input.approvedAudit).statement,
		db
			.insert(tediApprovalRequests)
			.values({
				...input.approval,
				status: "approved",
				resolvedBy: "policy",
				resolvedAt: input.resolvedAt,
				payload: jsonWrite(
					jsonParameter(input.approval.payload),
					["approvalPolicyRevision"],
					policy.revision,
				),
				expiresAt: sql`CASE WHEN ${approvalPolicyRevisionFence(db, input.approval.orgId, policy.revision)} THEN ${input.approval.expiresAt} ELSE NULL END`,
				resolution: input.resolution,
				workflowId: input.approval.workflowId ?? null,
			})
			.returning(
				selectedStoredColumns(
					tediApprovalRequests,
					approvalRequestStoredColumns,
				),
			),
		db
			.update(kernelRuntimeRuns)
			.set({ metadata: input.metadata, updatedAt: input.resolvedAt })
			.where(
				and(
					eq(kernelRuntimeRuns.id, input.runId),
					eq(kernelRuntimeRuns.organizationId, input.approval.orgId),
					eq(kernelRuntimeRuns.status, "running"),
					isNull(
						sql`${jsonRead(kernelRuntimeRuns.metadata, ["kernelWriteExecutedAt"])}`,
					),
				),
			)
			.returning({ id: kernelRuntimeRuns.id }),
	]);
	announceApprovalChange(input.approval.orgId);
	return runs.length > 0;
}
