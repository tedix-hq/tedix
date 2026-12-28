import { announceApprovalChange } from "../../core-store/work-change";
import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { eq, gt } from "drizzle-orm";
import type { DbClient } from "../../client";
import { tediApprovalRequests } from "../../schema-pg/tables/tedis";
import type { TediApprovalRequest } from "../../schema/approvals";
import { runtimePolicyResolutionGate } from "../approval-internals";
import { getApprovalRequestById } from "../approval-reads";
import {
	executeApprovalResolutionCas,
	type ResolveApprovalRequestParams,
	type ResolveKernelPolicyApprovalParams,
} from "./resolution-cas";

export function resolveKernelPolicyApproval(
	db: DbClient,
	input: ResolveKernelPolicyApprovalParams,
): Promise<TediApprovalRequest | undefined> {
	return resolveApproval(
		db,
		input.id,
		{ status: "approved", resolvedBy: "policy", resolution: input.resolution },
		input,
	);
}

export function resolveApprovalRequest(
	db: DbClient,
	id: string,
	params: ResolveApprovalRequestParams,
): Promise<TediApprovalRequest | undefined> {
	return resolveApproval(db, id, params);
}

async function resolveApproval(
	db: DbClient,
	id: string,
	params: ResolveApprovalRequestParams,
	policyAudit?: ResolveKernelPolicyApprovalParams,
): Promise<TediApprovalRequest | undefined> {
	const resolvedAt = new Date().toISOString();
	const conditions = [
		eq(tediApprovalRequests.id, id),
		eq(tediApprovalRequests.status, "pending"),
	];
	if (policyAudit)
		conditions.push(eq(tediApprovalRequests.orgId, policyAudit.organizationId));
	if (params.expectedProposal) {
		const { orgId, payload } = params.expectedProposal;
		conditions.push(
			eq(tediApprovalRequests.orgId, orgId),
			eq(tediApprovalRequests.payload, payload),
		);
	}
	if (params.machineWriteScope)
		conditions.push(
			eq(tediApprovalRequests.actionType, HOME_MACHINE_WRITE_ACTION),
		);
	const policyGate = await runtimePolicyResolutionGate(
		db,
		id,
		params,
		resolvedAt,
		policyAudit?.organizationId,
	);
	if (!policyGate.allowed) return policyGate.pending;
	conditions.push(...policyGate.conditions);
	if (params.status === "approved") {
		conditions.push(gt(tediApprovalRequests.expiresAt, resolvedAt));
	}
	const decisionId = crypto.randomUUID();
	// Read only to redact the fallback label; the batch still decides whether
	// this request can resolve and reads edge ownership from the updated row.
	const approval =
		params.status !== "cancelled" && params.resolution == null
			? await getApprovalRequestById(db, id)
			: undefined;
	const resolved = await executeApprovalResolutionCas(
		db,
		params,
		{
			id,
			decisionId,
			resolvedAt,
			note:
				params.resolution ?? `${params.status}: ${approval?.description ?? ""}`,
		},
		conditions,
		policyGate.policyRevision,
		policyAudit,
	);
	if (resolved) announceApprovalChange(resolved.orgId);
	return resolved;
}
