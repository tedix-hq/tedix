import { coreDb } from "@tedix/db/core-store/scope";
import { createApprovalRequest } from "@tedix/db/queries/approvals/create";
import { resolveApprovalRequest } from "@tedix/db/queries/approvals/resolve";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import {
	getOrganizationApprovalPolicy,
	evaluateRuntimeApprovalPolicy,
} from "@tedix/db/queries/os-approval-rules";
import { nativeToolAutonomyRisk } from "@tedix/api-contract/utils/delegation-autonomy-policy";
import type { AigMetadata } from "./llm";

interface NativeApproval {
	approvalId: string;
	runId: string;
	toolCallId: string;
	toolName: string;
	expiresAt: number;
	status?: "pending" | "approved" | "rejected";
}

/** Native Pi keeps its wait task; named decisions use the canonical runtime latch. */
export async function nativeToolPolicyApproval(
	env: CloudflareEnv,
	metadata: AigMetadata | null,
	approval: NativeApproval,
	decision?: { userId: string; approved: boolean },
) {
	if (decision?.approved === false) return "rejected";
	if (!metadata?.orgId || !metadata.tediId)
		throw new Error(
			"Native approval has no authenticated organization and tedi",
		);
	const db = coreDb(env);
	const policy = await getOrganizationApprovalPolicy(db, metadata.orgId);
	const action = {
		orgId: metadata.orgId,
		actionType: `native:${approval.toolName}`,
		payload: {
			kind: "native_tool",
			riskTier: nativeToolAutonomyRisk(approval.toolName),
			runId: approval.runId,
			toolCallId: approval.toolCallId,
			toolName: approval.toolName,
		},
	};
	const evaluation = evaluateRuntimeApprovalPolicy(policy, action);
	if (!evaluation.evaluated)
		throw new Error("Native approval policy could not be evaluated");
	if (!evaluation.requirements.length)
		return decision
			? decision.approved
				? "approved"
				: "rejected"
			: (approval.status ?? "pending");
	const digest = Array.from(
		new Uint8Array(
			await crypto.subtle.digest(
				"SHA-256",
				new TextEncoder().encode(
					`${metadata.orgId}:${approval.approvalId}:${policy.revision}`,
				),
			),
		),
	)
		.map((byte) => byte.toString(16).padStart(2, "0"))
		.join("");
	const id = `${digest.slice(0, 8)}-${digest.slice(8, 12)}-8${digest.slice(13, 16)}-a${digest.slice(17, 20)}-${digest.slice(20, 32)}`;
	let row = await getApprovalRequestById(db, id);
	if (!row)
		row = await createApprovalRequest(db, {
			id,
			tediId: metadata.tediId,
			...action,
			description: `Approve ${approval.toolName}`,
			createdAt: new Date().toISOString(),
			expiresAt: new Date(approval.expiresAt).toISOString(),
		});
	if (
		row.orgId !== metadata.orgId ||
		row.tediId !== metadata.tediId ||
		row.actionType !== action.actionType ||
		row.payload.runId !== approval.runId ||
		row.payload.toolCallId !== approval.toolCallId
	)
		throw new Error("Native approval does not match this tool call");
	if (!decision || row.status !== "pending") return row.status;
	const resolved = await resolveApprovalRequest(db, row.id, {
		status: "approved",
		resolvedBy: `user:${decision.userId}`,
		policyDecider: { type: "user", id: decision.userId },
	});
	if (!resolved)
		throw new Error("Native approval requires its designated active approvers");
	return resolved.status;
}
