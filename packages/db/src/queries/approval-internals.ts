import { HOME_MACHINE_WRITE_ACTION } from "@tedix/api-contract/schemas/machine-constants";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { and, eq, exists, sql } from "drizzle-orm";
import type { DbClient } from "../client";
import { coreTable } from "../core-store/client";
import { jsonRead } from "../core-store/dialect";
import {
	type TediApprovalRequest,
	tediApprovalRequests as d1TediApprovalRequests,
} from "../schema/approvals";
import { runtimeApprovalPolicyDecisions as d1RuntimeApprovalPolicyDecisions } from "../schema/os-approval-rules";
import type { ResolveApprovalRequestParams } from "./approvals/resolution-cas";
import { recordCardCreationEdges } from "./decision-graph-writers/card-creation";
import { areSameWorkParty } from "./external-agent-identity/canonical-party";
import {
	getOrganizationApprovalPolicy,
	evaluateRuntimeApprovalPolicy,
	approvalPolicyRevisionFence,
} from "./os-approval-rules";
import {
	buildActivePrincipalStatement,
	requireActivePrincipal,
} from "./work-items/factory-validation";

export async function recordApprovalCardCreation(
	db: DbClient,
	approval: TediApprovalRequest,
) {
	if (approval.status !== "pending") return;
	await recordCardCreationEdges(db, {
		id: `approval:${approval.id}`,
		orgId: approval.orgId,
		workItemId:
			typeof approval.payload.workItemId === "string"
				? approval.payload.workItemId
				: null,
		kind: "question",
		targetType: "user",
		subject: approval.description,
		prompt: approval.description,
		metadata:
			approval.actionType === HOME_MACHINE_WRITE_ACTION ? {} : approval.payload,
		createdAt: approval.createdAt,
	});
}

export function runtimeReceiptPolicyFence(db: DbClient) {
	const approvals = coreTable(db, d1TediApprovalRequests);
	return approvalPolicyRevisionFence(
		db,
		approvals.orgId,
		sql`COALESCE(${jsonRead(db, approvals.payload, ["approvalPolicyRevision"], "number")},0)`,
	);
}

export async function runtimePolicyResolutionGate(
	db: DbClient,
	id: string,
	params: ResolveApprovalRequestParams,
	resolvedAt: string,
	organizationId?: string,
) {
	const tediApprovalRequests = coreTable(db, d1TediApprovalRequests);
	const conditions: ReturnType<typeof approvalPolicyRevisionFence>[] = [];
	let policyRevision: number | undefined;
	const policyApproval =
		params.status === "approved"
			? await getApprovalRequestById(db, id, organizationId)
			: undefined;
	if (params.status === "approved") {
		if (
			!policyApproval ||
			policyApproval.status !== "pending" ||
			policyApproval.expiresAt <= resolvedAt
		)
			return { allowed: false, conditions };
		const policy = await getOrganizationApprovalPolicy(
			db,
			policyApproval.orgId,
		);
		policyRevision = policy.revision;
		const evaluation = evaluateRuntimeApprovalPolicy(policy, policyApproval);
		if (!evaluation.evaluated) return { allowed: false, conditions };
		if (
			params.payload &&
			!evaluateRuntimeApprovalPolicy(policy, {
				...policyApproval,
				payload: params.payload,
			}).automaticApprovalAllowed
		)
			return { allowed: false, conditions };
		conditions.push(
			approvalPolicyRevisionFence(db, policyApproval.orgId, policy.revision),
		);
		if (
			params.machineWriteScope === "grant" &&
			!evaluation.automaticApprovalAllowed
		)
			return { allowed: false, conditions };
		if (evaluation.requirements.length) {
			// Editing the approved action needs a new request and fresh votes.
			if (params.payload || params.delegatedApproval)
				return { allowed: false, conditions };
			const votes = coreTable(db, d1RuntimeApprovalPolicyDecisions);
			const digest = Array.from(
				new Uint8Array(
					await crypto.subtle.digest(
						"SHA-256",
						new TextEncoder().encode(JSON.stringify(policyApproval.payload)),
					),
				),
			)
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("");
			const voteId = (ruleId: string) =>
				`${id}:${policy.revision}:${digest}:${ruleId}`;
			conditions.push(eq(tediApprovalRequests.payload, policyApproval.payload));
			const decider = params.policyDecider;
			if (decider) {
				await requireActivePrincipal(db, {
					orgId: policyApproval.orgId,
					...decider,
				});
				if (
					await areSameWorkParty(db, {
						organizationId: policyApproval.orgId,
						left: decider,
						right: { type: "tedi", id: policyApproval.tediId },
					})
				)
					return { allowed: false, conditions };
				const requester = policyApproval.payload.requestingAgent;
				if (
					requester &&
					typeof requester === "object" &&
					!Array.isArray(requester) &&
					typeof requester.principalId === "string" &&
					["external_agent", "tedi", "user"].includes(
						String(requester.principalType),
					)
				) {
					if (
						await areSameWorkParty(db, {
							organizationId: policyApproval.orgId,
							left: decider,
							right: {
								type: requester.principalType as
									| "external_agent"
									| "tedi"
									| "user",
								id: requester.principalId,
							},
						})
					)
						return { allowed: false, conditions };
				}
				const matching = evaluation.requirements.filter(
					(requirement) =>
						requirement.approverType === decider.type &&
						requirement.approverId === decider.id,
				);
				const [firstVote, ...otherVotes] = matching.map((requirement) =>
					db
						.insert(votes)
						.values({
							id: voteId(requirement.ruleId!),
							organizationId: policyApproval.orgId,
							approvalId: id,
							policyRevision: policy.revision,
							ruleId: requirement.ruleId!,
							deciderType: decider.type,
							deciderId: decider.id,
							decidedAt: resolvedAt,
						})
						.onConflictDoNothing(),
				);
				if (!firstVote) return { allowed: false, conditions };
				await db.batch([firstVote, ...otherVotes]);
			}
			const recorded = await db
				.select()
				.from(votes)
				.where(
					and(
						eq(votes.organizationId, policyApproval.orgId),
						eq(votes.approvalId, id),
						eq(votes.policyRevision, policy.revision),
					),
				)
				.limit(1001);
			if (recorded.length > 1000) return { allowed: false, conditions };
			for (const requirement of evaluation.requirements) {
				await requireActivePrincipal(db, {
					orgId: policyApproval.orgId,
					type: requirement.approverType!,
					id: requirement.approverId!,
				});
				conditions.push(
					exists(
						buildActivePrincipalStatement(db, {
							orgId: policyApproval.orgId,
							type: requirement.approverType!,
							id: requirement.approverId!,
						}),
					),
				);
				if (
					!recorded.some(
						(vote) =>
							vote.id === voteId(requirement.ruleId!) &&
							vote.ruleId === requirement.ruleId &&
							vote.deciderType === requirement.approverType &&
							vote.deciderId === requirement.approverId,
					)
				)
					return {
						allowed: false,
						pending: decider ? policyApproval : undefined,
						conditions,
					};
			}
		}
	}
	return { allowed: true, conditions, policyRevision };
}
