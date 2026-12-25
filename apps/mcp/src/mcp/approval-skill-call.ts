import type { CallToolResult } from "@modelcontextprotocol/server";
import {
	SKILL_CALL_APPROVAL_META_KEY,
	SKILL_CALL_APPROVAL_PENDING_META_KEY,
} from "@tedix/mcp-shared/tool-result";
import {
	approvalArgsHash,
	approvalFailure,
	emitGovernanceAuditEvent,
	reportApprovalEvidence,
	type ApprovalContext,
	type ApprovalTool,
	type DestructiveApprovalOptions,
} from "./governance";
import { retryOnceOnTransientFailure } from "./approval-caller-checks";
import { readConfiguredApprovalPolicy } from "./approval-policy";
import { boundedStep } from "./phase-timings";
import type { ServerContext } from "./server-context";

type RequestSkillToolApproval =
	ServerContext["apiClient"]["mcpGovernance"]["requestSkillToolApproval"];

const REFUSALS = {
	rejected: "was rejected by its reviewer",
	expired: "was not decided in time",
	used: "was already used",
	void: "is no longer valid",
} as const;

/**
 * Decides a skill run's destructive call one exact call at a time when no
 * standing consent covers it. `resume` reads the decision the run waited for;
 * `park` opens the card. Both return null for a consumed approval, the refusal
 * otherwise, and undefined when this call cannot wait for a person.
 */
export function skillCallApproval(
	agent: ApprovalContext,
	tool: ApprovalTool,
	options: DestructiveApprovalOptions | undefined,
	call: Omit<
		Parameters<RequestSkillToolApproval>[0],
		"callKey" | "stepName" | "args" | "create" | "mountDigest"
	> & { mountDigest: string | undefined },
	checkSensitiveLatch: () => Promise<CallToolResult | null>,
) {
	const mode = options?.extra?._meta?.[SKILL_CALL_APPROVAL_META_KEY];
	const request = agent.apiClient?.mcpGovernance?.requestSkillToolApproval;
	const { workflowIdempotencyKey: callKey, workflowStepName: stepName } =
		agent.callerIdentity ?? {};
	const { mountDigest } = call;
	const decide = async (
		create: boolean,
	): Promise<CallToolResult | null | undefined> => {
		if (
			(mode !== "park" && mode !== "resume") ||
			!request ||
			!callKey ||
			!stepName ||
			!mountDigest ||
			readConfiguredApprovalPolicy(agent, tool) === "work_item"
		)
			return undefined;
		const blocked = await checkSensitiveLatch();
		if (blocked) return blocked;
		const args = options?.args ?? {};
		const decision = await boundedStep(agent, "skill_call_approval", () =>
			// A run may have waited hours for this; one lost request is not a refusal.
			retryOnceOnTransientFailure(() =>
				request({
					...call,
					mountDigest,
					callKey,
					stepName,
					args: args as Parameters<RequestSkillToolApproval>[0]["args"],
					create,
				}),
			),
		);
		const { status, approvalRequestId, url, evidence } = decision;
		if (status === "none") return undefined;
		if (status === "pending")
			return {
				isError: true,
				content: [
					{
						type: "text",
						text: `Action "${tool.toolId}" waits for a person to approve it. No side effect was executed.`,
					},
				],
				_meta: {
					[SKILL_CALL_APPROVAL_PENDING_META_KEY]: { approvalRequestId, url },
				},
			};
		if (status !== "approved" || !evidence)
			// "forbidden" keeps the workflow from retrying a final decision.
			return approvalFailure(
				`Action "${tool.toolId}" is forbidden: its approval request ${REFUSALS[status === "approved" ? "void" : status]}. No side effect was executed.`,
			);
		const reason = "One exact call approved for this skill run";
		reportApprovalEvidence(options, {
			...evidence,
			kind: "owner_request",
			approvalRequestId,
			boundArgsHash: await approvalArgsHash(args),
			singleUse: true,
			reason,
		});
		emitGovernanceAuditEvent(agent, tool, "destructive_approved", reason, {
			approvalRequestId,
			approvedBy: evidence.approverId,
			skillId: call.skillId,
			skillRunId: call.runId,
		});
		return null;
	};
	return {
		resume: () => (mode === "resume" ? decide(false) : undefined),
		park: () => decide(true),
	};
}
