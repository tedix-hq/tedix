import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import { delegationResolutionAction } from "@tedix/api-contract/utils/delegation-resolution-claim";
import { homeDelegationApprovalId } from "@tedix/api-contract/utils/home-delegation-approval";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import { describeToolCall } from "@/lib/chat-tool-descriptions";
import { OS_COPY } from "@/shared/os-copy";
import type { ApprovalCardData } from "./chat-approval-data";
import { asString, TERMINAL_RUN_STATUSES } from "./chat-card-data";

// Match the reason stored on existing delegation proposals.
const WORKSTATION_NOT_STARTED_REASON =
	"embodied work for an isolate with a cold workstation";

/** Explain why a delegation needs approval. */
function delegationHoldReason(code: string, tediName: string): string {
	const copy = OS_COPY.approvalCard;
	const reserved = /^human-reserved:\s*(.+)$/.exec(code);
	if (reserved) {
		const actions = [
			...new Set(
				reserved[1]!
					.split(",")
					.map((id) => copy.reservedActions[id.trim()])
					.filter((action): action is string => Boolean(action)),
			),
		];
		return actions.length
			? copy.reservedReason(actions.join(" or "))
			: copy.policyReason;
	}
	if (code.startsWith("human correction requires approval"))
		return copy.askedForApproval;
	if (code === "operator explicitly held dispatch for approval")
		return copy.heldByOperator;
	const risk =
		/^(low|medium|high|critical|unknown) risk requires human approval$/.exec(
			code,
		);
	if (risk) return copy.riskReason(risk[1]!);
	if (/\bentrustment\b/.test(code)) return copy.notTrusted(tediName);
	const holds = copy.holds;
	const denied = /^dispatch denied by (session|tedi|org) policy/.exec(code);
	if (denied?.[1] === "org") return holds.orgPolicyDeny;
	if (denied?.[1] === "tedi") return holds.tediPolicyDeny(tediName);
	if (denied?.[1] === "session") return holds.sessionPolicyDeny;
	if (code.startsWith(WORKSTATION_NOT_STARTED_REASON))
		return holds.workstationCold(tediName);
	if (code.startsWith("workstation warming"))
		return holds.workstationWarming(tediName);
	if (code === "target not active") return holds.targetInactive(tediName);
	if (code === "target requires approval for its actions")
		return holds.targetAsksFirst(tediName);
	if (code === "target has no authorized scope groups")
		return holds.noGrants(tediName);
	if (code === "speaker lacks approval authority")
		return holds.speakerNoAuthority;
	if (code === "route classified as high risk") return holds.highRisk;
	if (
		code.startsWith("capability gap") ||
		code.includes("without body/workstation capability")
	)
		return holds.noWorkstation(tediName);
	if (code.startsWith("capacity:")) return holds.atCapacity(tediName);
	return copy.policyReason;
}

/**
 * Pending delegation approvals for a conversation, joined from
 * `runSet.approvalMirrors` (absent under `summary: true` — fetch the full run
 * set when rendering approvals). The respond target is the parent
 * `requires_approval` run matched by `childRunId`.
 */
export function approvalsFromRunSet(
	runSet: Pick<HomeRunSet, "runs" | "approvalMirrors">,
	tediNames: Record<string, string> = {},
	nowMs: number = Date.now(),
): ApprovalCardData[] {
	const mirrored = Object.values(runSet.approvalMirrors ?? {}).map((mirror) => {
		const parentRun = runSet.runs.find(
			(run) => run.childRunId === mirror.childRunId,
		);
		const tediName = mirror.delegatedTediId
			? (tediNames[mirror.delegatedTediId] ?? null)
			: null;
		return {
			approvalId: mirror.approvalRequestId,
			runId: parentRun?.id ?? mirror.childRunId,
			summary: "Delegated work is blocked on your approval",
			tediName,
			status: mirror.status,
			requestedAt: mirror.blockedAt,
		};
	});
	const recommendations = runSet.runs.flatMap((run): ApprovalCardData[] => {
		const metadata = asRecord(run.metadata);
		const delegation = asRecord(metadata?.homeDelegation);
		const decision = asRecord(delegation?.decision);
		if (!delegation || !decision) return [];
		if (decision.mode !== "needs_approval") return [];
		// A child or resolved proposal is no longer a recommendation. Terminal
		// drafts remain visible as history, without reopening their approval gate.
		if (run.childRunId) return [];
		const workOrder = asRecord(delegation.workOrder);
		const delegationStatus = (
			asString(delegation.resolutionStatus) ?? asString(workOrder?.status)
		)?.toLowerCase();
		if (
			delegationStatus &&
			delegationStatus !== "draft" &&
			delegationStatus !== "pending"
		) {
			return [];
		}
		const targetTediId = asString(workOrder?.targetTediId);
		const targetLabel = asString(workOrder?.targetTediLabel);
		const tediName =
			targetLabel ?? (targetTediId ? (tediNames[targetTediId] ?? null) : null);
		const reason = asString(decision.reason) ?? "";
		const reasonCode = reason.startsWith(WORKSTATION_NOT_STARTED_REASON)
			? null
			: reason || null;
		const copy = OS_COPY.approvalCard;
		const request = copy.delegationRequest(tediName ?? copy.selectedTedi);
		const holdReason = [
			request,
			delegationHoldReason(reason, tediName ?? copy.thisTedi),
		].join(" ");
		// The hold is placed when the run is created; later run updates (the
		// decision itself) must not move "asked".
		const requestedAt = run.createdAt;
		if (TERMINAL_RUN_STATUSES.has(run.status)) {
			const reconciliation = asRecord(metadata?.kernelReconciliation);
			const expiredReason =
				reconciliation?.action === "mark_expired"
					? asString(reconciliation.reason)
					: undefined;
			return [
				{
					approvalId: homeDelegationApprovalId(run.id),
					runId: run.id,
					summary: expiredReason
						? "Delegation approval expired"
						: `Delegation proposal from ${run.status} run`,
					detail: holdReason,
					reasonCode,
					tediName,
					tediId: targetTediId ?? null,
					status: "pending",
					decisionMode: "no_action",
					noActionNote: expiredReason
						? `Expired without a decision: ${expiredReason}. Nothing was dispatched.`
						: "This run has ended. The proposal is retained as history and cannot be approved or rejected.",
					requestedAt,
				},
			];
		}
		const expiresAt = asString(delegation.expiresAt) ?? null;
		const expiresAtMs = expiresAt ? Date.parse(expiresAt) : Number.NaN;
		const review = delegationAgentReviewState(
			asRecord(delegation.agentReview),
			tediNames,
			nowMs,
		);
		if (review?.state === "approved") return [];
		if (review?.state === "pending") {
			// The org's approval tedi is deciding: no operator buttons (and no
			// session auto-approval) until it declines or the review expires.
			return [
				{
					approvalId: homeDelegationApprovalId(run.id),
					runId: run.id,
					summary: `Awaiting ${review.approverName} decision`,
					detail: holdReason,
					reasonCode,
					tediName,
					status: "pending" as const,
					decisionMode: "no_action" as const,
					noActionNote: `${review.approverName} decides through the Work approval plane; you'll be asked only if it declines or the review expires.`,
					requestedAt,
				},
			];
		}
		const resolution = delegationResolutionAction(metadata, nowMs);
		return [
			{
				approvalId: homeDelegationApprovalId(run.id),
				runId: run.id,
				summary: tediName ? `${tediName} is ready to start` : "Ready to start",
				detail: review ? `${review.outcome}. ${holdReason}` : holdReason,
				reasonCode,
				tediName,
				tediId: targetTediId ?? null,
				requestPreview: delegationRequestPreview(workOrder),
				status: "pending" as const,
				requestedAt,
				expiresAt,
				...(Number.isFinite(expiresAtMs) && expiresAtMs <= nowMs
					? { expired: true }
					: {}),
				// A pending or unfinished decision is never auto-approved.
				...(resolution.kind === "decide"
					? {
							sessionScopeKey: `delegate:${targetTediId ?? targetLabel ?? "?"}`,
						}
					: { resolution }),
			},
		];
	});
	// Parked Home tool writes: the run holds the approval id and the exact
	// proposed call, so the card can be answered in the thread.
	const writes = runSet.runs.flatMap((run): ApprovalCardData[] => {
		if (run.status !== "requires_approval") return [];
		const metadata = asRecord(run.metadata);
		const approvalId = asString(metadata?.approvalRequestId);
		const proposal = asRecord(metadata?.kernelWriteProposal);
		const toolName = asString(proposal?.toolName);
		if (!approvalId || !toolName) return [];
		const appSlug = asString(proposal?.appSlug);
		const args =
			proposal?.args === undefined ? null : JSON.stringify(proposal.args);
		return [
			{
				approvalId,
				runId: run.id,
				summary:
					asString(proposal?.summary) ??
					describeToolCall(toolName, asRecord(proposal?.args)),
				detailDisclosure: true,
				detail: args && args.length > 240 ? `${args.slice(0, 239)}…` : args,
				...(proposal?.args === undefined ? {} : { args: proposal.args }),
				toolName,
				appSlug,
				...(asString(proposal?.riskTier)
					? { riskTier: asString(proposal?.riskTier) }
					: {}),
				status: "pending",
				requestedAt: run.createdAt,
				sessionScopeKey: `write:${appSlug ?? "?"}:${toolName}`,
			},
		];
	});
	return [...mirrored, ...recommendations, ...writes];
}

/** The operator's request without context tokens, cut to one readable line. */
function delegationRequestPreview(
	workOrder: Record<string, unknown> | null,
): string | null {
	const request = (
		asString(workOrder?.sourceContent) ??
		asString(workOrder?.objective) ??
		""
	)
		.replace(/\[\[tedix-context:[^\]]*\]\]/g, " ")
		.replace(/^#+\s*/gm, "")
		.replace(/\s+/g, " ")
		.trim();
	if (!request) return null;
	return request.length > 160 ? `${request.slice(0, 159).trimEnd()}…` : request;
}

/**
 * Project `homeDelegation.agentReview` (the org's approval tedi deciding a
 * held delegation) into card state. Expiry is derived here, never stored.
 */
function delegationAgentReviewState(
	review: Record<string, unknown> | null,
	tediNames: Record<string, string>,
	nowMs: number,
):
	| { state: "pending"; approverName: string }
	| { state: "approved"; approverName: string }
	| { state: "declined"; approverName: string; outcome: string }
	| null {
	if (!review) return null;
	const approverTediId = asString(review.approverTediId);
	const approverName =
		asString(review.approverTediLabel) ??
		(approverTediId ? tediNames[approverTediId] : undefined) ??
		"The approval tedi";
	const status = asString(review.status);
	if (status === "approved") return { state: "approved", approverName };
	if (status === "pending") {
		const expiresAtMs = Date.parse(asString(review.expiresAt) ?? "");
		if (Number.isFinite(expiresAtMs) && expiresAtMs > nowMs)
			return { state: "pending", approverName };
		return {
			state: "declined",
			approverName,
			outcome: `${approverName} did not decide before the review expired`,
		};
	}
	if (status === "rejected") {
		const rationale = asString(review.rationale) ?? asString(review.reason);
		return {
			state: "declined",
			approverName,
			outcome: rationale
				? `${approverName} declined: ${rationale}`
				: `${approverName} declined`,
		};
	}
	if (status === "unavailable") {
		const reason = asString(review.reason);
		return {
			state: "declined",
			approverName,
			outcome: reason
				? `${approverName} could not review: ${reason}`
				: `${approverName} could not review`,
		};
	}
	return null;
}
