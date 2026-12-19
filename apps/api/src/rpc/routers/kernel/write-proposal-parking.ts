import { findApprovalRule } from "../approval-rule-matcher";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";
import { emitProgress } from "./turn-work-progress";
import { kernelWriteSummary } from "./write-card";
import type { DirectKernelWriteInput } from "./write-direct";
import { type KernelExecutionAttempt } from "./gateway-attribution";
import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import {
	decideKernelWriteApproval,
	resolveApprovalTtlHours,
} from "@tedix/api-contract/utils/kernel-write-approval";
import { createApprovalRequestWithAudit } from "@tedix/db/queries/approvals/create";
import { getApprovalRequestById } from "@tedix/db/queries/approval-reads";
import { toJsonRecord } from "@tedix/db/utils/json";
import { pilotTediApprovalProposals } from "../../../services/organization-interactions";
import type { KernelResult } from "./kernel-types";
import { configuredKernelPlanningModel, type KernelEnv } from "./llm";
import type { HomeToolWritePayload } from "./write-executor-owner-tool";
import {
	type KernelWriteProposal,
	type KernelWriteProposalDeclined,
	type KernelWriteProposalStage,
	type WriteProposalEnv,
} from "./write-proposal";

/**
 * A saved Deck rule is standing consent for one low-risk tool, not authority
 * over the tenant's write tier: when an administrator switched automatic
 * low-risk approval off, every write still waits for a person.
 */
export function standingRulesAllowed(input: KernelTurnWorkInput): boolean {
	return input.governancePolicy?.writeTier?.autoApproveLowRisk !== false;
}

/**
 * Approved-write layer (v1). A `propose_tool_write` route plans one
 * concrete write call and parks it behind a human approval card; the run
 * never executes anything before approval. Fail-soft at every gate: when
 * planning or approval-row creation fails, the turn keeps the
 * recommendation-text fallback behavior (`writeProposal` stays null).
 */
export async function planAndParkKernelWriteProposal(
	deps: KernelTurnWorkDeps,
	input: KernelTurnWorkInput,
	kernelResult: KernelResult | null,
	executionAttempts: KernelExecutionAttempt[],
	onStage?: (stage: KernelWriteProposalStage) => void,
): Promise<{
	writeProposal: KernelWriteProposal | null;
	writeProposalDeclined: KernelWriteProposalDeclined | null;
	writeApprovalRequestId: string | null;
	ruleResolution?: string;
	preparedAutoWrite?: Pick<
		DirectKernelWriteInput,
		"approval" | "requestedAudit"
	>;
}> {
	const { organizationId, conversationId, runId, content, createdAt } = input;
	// Approved-write layer (v1): a propose_tool_write route plans one
	// concrete write call and parks it behind a human approval card —
	// the run never executes anything before approval. Fail-soft at
	// every gate: when planning or approval-row creation fails, the
	// turn keeps today's recommendation-text behavior.
	let writeProposal: KernelWriteProposal | null = null;
	let writeProposalDeclined: KernelWriteProposalDeclined | null = null;
	if (kernelResult?.route?.routeKind === "propose_tool_write") {
		emitProgress(
			deps,
			"Drafting write proposal",
			undefined,
			undefined,
			"generating",
		);
		const writeGatewayContext = {
			organizationId,
			runId,
			sessionKey: conversationId,
			source: "kernel:write-proposal",
		};
		const writeModel = await configuredKernelPlanningModel(
			deps.env as unknown as KernelEnv,
			writeGatewayContext,
		);
		writeProposal = await deps
			.writeProposalPlanner({
				db: deps.db,
				env: deps.env as unknown as WriteProposalEnv,
				organizationId,
				route: kernelResult.route,
				workWriteGateway: kernelResult.workWriteGateway,
				actingUserId: input.descopeUserId,
				content,
				gatewayContext: { organizationId, runId, sessionKey: conversationId },
				onExecutionAttempts: (attempts) => executionAttempts.push(...attempts),
				model: writeModel?.model ?? null,
				onStage,
				onDecline: (declined) => {
					writeProposalDeclined = declined;
				},
			})
			.catch((error) => {
				console.warn({
					component: "kernel.turn_work",
					event: "write_proposal_planning_failed",
					error: safeExceptionTopology(error),
				});
				writeProposalDeclined = {
					stage: "error",
					detail: deps.errorMessage(error).slice(0, 200),
				};
				return null;
			});
		executionAttempts.push(...(writeModel?.attempts ?? []));
	}
	let writeApprovalRequestId: string | null = null;
	let ruleResolution: string | undefined;
	let preparedAutoWrite:
		| Pick<DirectKernelWriteInput, "approval" | "requestedAudit">
		| undefined;
	if (writeProposal) {
		try {
			const anchorTediId =
				await deps.resolveKernelWriteAnchorTediId(organizationId);
			if (anchorTediId) {
				const writeApprovalId =
					await deps.homeToolWriteApprovalRequestId(runId);
				const writePayload: HomeToolWritePayload = {
					kind: "home_tool_write",
					appSlug: writeProposal.appSlug,
					toolName: writeProposal.toolName,
					args: writeProposal.args,
					organizationId,
					homeRunId: runId,
					conversationId,
					initiatedByUserId: input.descopeUserId ?? null,
					...(!input.descopeUserId && input.externalAgentPrincipalId
						? { initiatedByAgentPrincipalId: input.externalAgentPrincipalId }
						: {}),
					transport: writeProposal.transport,
					...(writeProposal.editableFields?.length
						? { editableFields: writeProposal.editableFields }
						: {}),
					...(writeProposal.additionalArgs?.length
						? { additionalArgs: writeProposal.additionalArgs }
						: {}),
				};
				const writeApprovalTtlHours = resolveApprovalTtlHours(
					input.governancePolicy,
				);
				const prepared = {
					approval: {
						id: writeApprovalId,
						tediId: anchorTediId,
						orgId: organizationId,
						actionType: "home.tool_write",
						description: kernelWriteSummary(writeProposal),
						payload: toJsonRecord({
							...writePayload,
							riskTier: writeProposal.riskTier,
							...(writeProposal.declaredClass
								? { declaredClass: writeProposal.declaredClass }
								: {}),
						}),
						createdAt,
						expiresAt: deps.offsetIso(
							createdAt,
							writeApprovalTtlHours * 60 * 60 * 1000,
						),
					},
					requestedAudit: {
						organizationId,
						actorId: "kernel",
						actorType: "kernel",
						action: "approval.requested",
						resourceType: "approval_request",
						resourceId: writeApprovalId,
						metadata: {
							source: "kernelRuntime.proposeToolWrite",
							actionType: "home.tool_write",
							homeRunId: runId,
							conversationId,
							appSlug: writeProposal.appSlug,
							toolName: writeProposal.toolName,
							riskTier: writeProposal.riskTier,
							initiatedByUserId: input.descopeUserId ?? null,
						},
					},
				} satisfies Pick<DirectKernelWriteInput, "approval" | "requestedAudit">;
				const decision = decideKernelWriteApproval({
					policy: input.governancePolicy,
					sessionAllowlist: input.sessionWriteAllowlist,
					proposal: writeProposal,
				});
				if (decision.autoResolve && deps.executeDirectWrite) {
					preparedAutoWrite = prepared;
				} else {
					const existingApproval = await getApprovalRequestById(
						deps.db,
						writeApprovalId,
					);
					const [proposal] = await pilotTediApprovalProposals(
						deps.env,
						organizationId,
						[existingApproval ?? prepared.approval],
					);
					const approval =
						existingApproval ??
						(await createApprovalRequestWithAudit(
							deps.db,
							{ ...prepared.approval, payload: proposal!.payload },
							prepared.requestedAudit,
						));
					const rule = standingRulesAllowed(input)
						? await findApprovalRule(deps.db, approval, organizationId)
						: undefined;
					if (rule) ruleResolution = rule.approvalReason;
				}
				writeApprovalRequestId = writeApprovalId;
			} else {
				console.warn({
					component: "kernel.turn_work",
					event: "write_approval_anchor_missing",
				});
			}
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "write_approval_creation_failed",
				error: safeExceptionTopology(error),
			});
			writeApprovalRequestId = null;
		}
	}
	return {
		writeProposal,
		writeProposalDeclined,
		writeApprovalRequestId,
		ruleResolution,
		preparedAutoWrite,
	};
}
