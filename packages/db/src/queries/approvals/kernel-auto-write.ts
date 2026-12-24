import { and, eq, isNull, sql } from "drizzle-orm";
import type { DbClient } from "../../client";
import { coreTable } from "../../core-store/client";
import { jsonRead, jsonWrite, jsonParameter } from "../../core-store/dialect";
import {
	tediApprovalRequests as d1TediApprovalRequests,
	approvalRequestStoredColumns,
} from "../../schema/approvals";
import { kernelRuntimeRuns as d1KernelRuntimeRuns } from "../../schema/kernel-runtime-runs";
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
	const kernelRuntimeRuns = coreTable(db, d1KernelRuntimeRuns);
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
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
					db,
					jsonParameter(db, input.approval.payload),
					["approvalPolicyRevision"],
					policy.revision,
				),
				expiresAt: sql`CASE WHEN ${approvalPolicyRevisionFence(db, input.approval.orgId, policy.revision)} THEN ${input.approval.expiresAt} ELSE NULL END`,
				resolution: input.resolution,
				workflowId: input.approval.workflowId ?? null,
			})
			.returning(
				selectedStoredColumns(
					coreTable(db, d1TediApprovalRequests),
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
						sql`${jsonRead(db, kernelRuntimeRuns.metadata, ["kernelWriteExecutedAt"])}`,
					),
				),
			)
			.returning({ id: kernelRuntimeRuns.id }),
	]);
	return runs.length > 0;
}
