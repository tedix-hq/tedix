import { asString, TERMINAL_RUN_STATUSES } from "./chat-cards";
import { ApprovalDecisionCopy } from "@/components/approval-decision-copy";
import { JsonDetails } from "@/components/chat-structured-content";
import { describeToolCall } from "@/lib/chat-structured-content";
import { Check, Info, ShieldWarning, X } from "@phosphor-icons/react";
import type { HomeRunSet } from "@tedix/api-contract/schemas/kernel-runs";
import { useState } from "react";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultTrigger,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import {
	Tooltip,
	TooltipContent,
	TooltipTrigger,
} from "@/components/kumo/tooltip";
import { useOsFormattingPreferences } from "@/lib/format";
import { absoluteTime, relativeTime } from "@/lib/time";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { cn } from "@/lib/utils";
import { OS_COPY } from "@/shared/os-copy";
import {
	homeDelegationApprovalId,
	isHomeDelegationApprovalId,
} from "@tedix/api-contract/utils/home-delegation-approval";
import { asRecord } from "@tedix/api-contract/utils/is-record";
import {
	type DelegationResolutionAction,
	delegationResolutionAction,
} from "@tedix/api-contract/utils/delegation-resolution-claim";

export type ApprovalCardData = {
	/** approvalRequestId — the identity handed back to onResolve. */
	approvalId: string;
	/** The PARENT Home run to respond on (`kernelRuntime.respondApproval`). */
	runId: string;
	summary: string;
	/** operatorQuestion / args preview — the secondary explanatory line. */
	detail?: string | null;
	/** Tool arguments stay behind the details disclosure. */
	detailDisclosure?: boolean;
	/** The proposed call's full arguments, shown as formatted JSON. */
	args?: unknown;
	/** The proposed tool and app, shown quietly under the details. */
	toolName?: string | null;
	appSlug?: string | null;
	/** The proposed write's classified risk ("low", "medium", "high"). */
	riskTier?: string | null;
	/** The raw policy code behind `detail`, shown only in a tooltip. */
	reasonCode?: string | null;
	tediName?: string | null;
	/** The tedi the request acts for or delegates to, when known. */
	tediId?: string | null;
	/** First words of the operator's delegated request (untrusted text). */
	requestPreview?: string | null;
	status: "pending" | "escalated";
	/** Defaults to "approve_or_reject"; "no_action" renders without buttons. */
	decisionMode?: "approve_or_reject" | "no_action";
	/** Replaces the generic "no_action" explanation when a card knows why. */
	noActionNote?: string;
	/** Expired approvals are denied by default and render without buttons. */
	expired?: boolean;
	requestedAt?: string | null;
	/** End of the review window; the request expires unanswered after it. */
	expiresAt?: string | null;
	/** In-memory-only CLI-compatible scope for "always allow this session". */
	sessionScopeKey?: string;
	/**
	 * A decision on this delegation is being recorded, or was recorded by a
	 * resolver that was cut off. Absent means Approve and Reject both work.
	 */
	resolution?: Exclude<DelegationResolutionAction, { kind: "decide" }>;
};

/** The person's one available action while a decision is pending or unfinished. */
export function resolutionNote(
	resolution: NonNullable<ApprovalCardData["resolution"]>,
): string {
	return resolution.kind === "recording"
		? "Being recorded… A decision on this request is being saved. Check again in a moment."
		: `Your earlier ${resolution.decision === "approve" ? "approval" : "rejection"} was recorded but did not finish. ${resolution.decision === "approve" ? "Approve" : "Reject"} again to finish it.`;
}

export function hasOsApprovalAuthority(
	authority: { permissions: readonly string[] } | undefined,
): boolean {
	return (
		authority?.permissions.some(
			(permission) =>
				permission === "os:approve" || permission === "settings:manage",
		) ?? false
	);
}

export function approvalsForAuthority(
	cards: readonly ApprovalCardData[],
	authority:
		| { role?: string | null; permissions: readonly string[] }
		| undefined,
): ApprovalCardData[] {
	return cards.map((card) => {
		if (card.decisionMode === "no_action" || card.expired) return card;
		const delegation = isHomeDelegationApprovalId(card.approvalId);
		const canDecide = delegation
			? authority?.permissions.includes("tedis:update") &&
				(authority.role === "owner" || authority.role === "admin")
			: hasOsApprovalAuthority(authority);
		return canDecide
			? card
			: {
					...card,
					decisionMode: "no_action",
					sessionScopeKey: undefined,
					noActionNote: delegation
						? "An organization owner or admin must decide this delegation. Your account cannot approve or reject it."
						: "Your account cannot decide this approval. Ask an authorized operator to review it.",
				};
	});
}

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
		const request = OS_COPY.approvalCard.delegationRequest(
			tediName ?? "the selected worker",
		);
		const holdReason = [
			request,
			delegationHoldReason(reason, tediName ?? "This worker"),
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

/**
 * Pending-approval card. Approve/Reject only dispatch the callback — the card
 * never flips its own state; the integrator resolves the outcome from
 * `approval.resolved` / run-set refresh and unmounts or re-renders the card.
 * `decision` maps 1:1 onto `kernelRuntime.respondApproval`'s `decision` enum.
 *
 * AUTHORITATIVE-ONLY, and never optimistic. Resolving an approval releases a
 * parked write proposal: the downstream tool call then actually runs. A card
 * that flipped to "approved" locally would claim an authorization the kernel
 * has not granted, and `tediApprovals.resolve` refuses a second attempt, so a
 * rollback could not undo it either. While the decision is in flight the card
 * stays exactly as it is, marked busy, and says what it is waiting for.
 */
export function ApprovalCard({
	approval,
	resolving = false,
	onResolve,
	onAlwaysApprove,
}: {
	approval: ApprovalCardData;
	resolving?: boolean;
	onResolve?: (
		approvalId: string,
		decision: "approve" | "reject",
		delegateRecommendation?: boolean,
	) => void;
	onAlwaysApprove?: (approvalId: string, scopeKey: string) => void;
}) {
	useOsFormattingPreferences();
	const expired = approval.expired === true;
	const decisionMode = approval.decisionMode ?? "approve_or_reject";
	const actionable = !expired && decisionMode === "approve_or_reject";
	const resolution = actionable ? approval.resolution : undefined;
	const isDelegation = isHomeDelegationApprovalId(approval.approvalId);
	// Only the clicked button shows progress; the rest are just disabled.
	const [clicked, setClicked] = useState<"approve" | "reject" | "delegate">();
	const inFlight = resolving ? clicked : undefined;
	const resolve = (choice: "approve" | "reject" | "delegate"): void => {
		setClicked(choice);
		onResolve?.(
			approval.approvalId,
			choice === "approve" ? "approve" : "reject",
			choice === "delegate" ? true : undefined,
		);
	};
	return (
		<li
			data-slot="approval-card"
			data-approval-status={expired ? "expired" : approval.status}
			data-pending={resolving || undefined}
			aria-busy={resolving || undefined}
			className="flex w-full justify-start"
		>
			<div
				className={cn(
					"grid w-full min-w-0 max-w-[860px] grid-cols-[auto_minmax(0,1fr)] items-start gap-x-3 gap-y-2.5 rounded-xl border px-3.5 py-2.5",
					expired
						? "border-kumo-hairline bg-kumo-base"
						: "border-kumo-warning bg-kumo-warning-tint",
				)}
			>
				<span className="mt-0.5 shrink-0 text-kumo-warning">
					<ShieldWarning size={18} aria-hidden />
				</span>
				<div className="flex min-w-0 flex-1 flex-col gap-0.5">
					<Text
						as="strong"
						tone="strong"
						weight="medium"
						className="tracking-[-0.2px]"
					>
						{sanitizeUntrustedText(approval.summary)}
					</Text>
					{approval.requestPreview ? (
						<Text
							as="p"
							role="body"
							className="break-words"
							data-slot="approval-request"
						>
							“{sanitizeUntrustedText(approval.requestPreview)}”
						</Text>
					) : null}
					{actionable && !isDelegation ? (
						<ApprovalDecisionCopy
							approval={{
								actionType: "home_request",
								review: {
									intent: approval.toolName ? "home_write" : "home_request",
								},
								riskTier: approval.riskTier,
							}}
						/>
					) : null}
					<Text as="span" role="label" tone="secondary">
						{approval.tediName
							? sanitizeUntrustedText(approval.tediName)
							: "Tedix"}
						{approval.status === "escalated" ? " · escalated" : ""}
						{approval.requestedAt ? (
							<>
								{" · asked "}
								<time
									dateTime={approval.requestedAt}
									title={absoluteTime(approval.requestedAt)}
								>
									{relativeTime(approval.requestedAt)}
								</time>
							</>
						) : null}
						{actionable && approval.expiresAt ? (
							<>
								{" · expires "}
								<time
									dateTime={approval.expiresAt}
									title={absoluteTime(approval.expiresAt)}
								>
									{relativeTime(approval.expiresAt)}
								</time>
							</>
						) : null}
					</Text>
					{approval.args !== undefined ? (
						<JsonDetails
							label="Details"
							payload={{
								complete: true,
								value: approval.args,
								raw: approval.detail ?? "",
							}}
						/>
					) : null}
					{approval.detail && approval.args === undefined ? (
						approval.detailDisclosure ? (
							<Collapsible>
								<CollapsibleDefaultTrigger className="group/disclosure">
									Details
								</CollapsibleDefaultTrigger>
								<CollapsibleDefaultContent keepMounted>
									<pre className="whitespace-pre-wrap break-words type-tedix-body">
										{sanitizeUntrustedText(approval.detail)}
									</pre>
								</CollapsibleDefaultContent>
							</Collapsible>
						) : (
							<Text as="p" role="body" className="break-words">
								{sanitizeUntrustedText(approval.detail)}
								{approval.reasonCode ? (
									<Tooltip>
										<TooltipTrigger
											render={
												<Button
													type="button"
													variant="ghost"
													size="icon-sm"
													aria-label={OS_COPY.approvalCard.policyDetails}
													data-slot="approval-reason-code"
													className="ml-1 inline-flex items-center justify-center align-[-2px] text-kumo-subtle hover:text-kumo-default"
												/>
											}
										>
											<Info size={14} aria-hidden />
										</TooltipTrigger>
										<TooltipContent>
											{OS_COPY.approvalCard.policyDetails}:{" "}
											{sanitizeUntrustedText(approval.reasonCode)}
										</TooltipContent>
									</Tooltip>
								) : null}
							</Text>
						)
					) : null}
					{expired ? (
						<Text as="span" role="label" tone="error">
							Expired — denied by default per safety policy.
						</Text>
					) : null}
					{!expired && decisionMode === "no_action" ? (
						<Text as="span" role="label" tone="secondary">
							{approval.noActionNote
								? sanitizeUntrustedText(approval.noActionNote)
								: "This request resolves through its own surface; no approve/deny decision applies here."}
						</Text>
					) : null}
					{resolution ? (
						<Text
							as="span"
							role="label"
							tone="secondary"
							data-slot="approval-resolution"
						>
							{resolutionNote(resolution)}
						</Text>
					) : null}
					{resolving ? (
						<span
							className="text-kumo-subtle type-tedix-caption"
							role="status"
							data-slot="approval-pending"
						>
							Waiting for Tedix to confirm your decision…
						</span>
					) : null}
				</div>
				{resolution?.kind === "finish" ? (
					<span className="col-span-2 flex min-w-0 flex-wrap items-center justify-start gap-2 pl-[30px]">
						<Button
							size="sm"
							icon={
								resolution.decision === "approve" ? (
									<Check size={14} />
								) : (
									<X size={14} />
								)
							}
							loading={inFlight === resolution.decision}
							disabled={resolving}
							onClick={() => resolve(resolution.decision)}
						>
							{resolution.decision === "approve"
								? "Finish approval"
								: "Finish rejection"}
						</Button>
					</span>
				) : actionable && !resolution ? (
					<span className="col-span-2 flex min-w-0 flex-wrap items-center justify-start gap-2 pl-[30px]">
						<Button
							size="sm"
							icon={<Check size={14} />}
							loading={inFlight === "approve"}
							disabled={resolving}
							onClick={() => resolve("approve")}
						>
							Approve
						</Button>
						<Button
							size="sm"
							variant="outline"
							icon={<X size={14} />}
							loading={inFlight === "reject"}
							disabled={resolving}
							onClick={() => resolve("reject")}
						>
							Reject
						</Button>
						<Button
							size="sm"
							variant="ghost"
							loading={inFlight === "delegate"}
							disabled={resolving}
							onClick={() => resolve("delegate")}
						>
							Decide for me
						</Button>
						{approval.sessionScopeKey ? (
							<Button
								size="sm"
								variant="ghost"
								disabled={resolving}
								onClick={() =>
									onAlwaysApprove?.(
										approval.approvalId,
										approval.sessionScopeKey as string,
									)
								}
							>
								Always allow this session
							</Button>
						) : null}
					</span>
				) : null}
			</div>
		</li>
	);
}
