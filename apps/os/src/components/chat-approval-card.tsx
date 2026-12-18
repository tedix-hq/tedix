import { ApprovalDecisionCopy } from "@/components/approval-decision-copy";
import { JsonDetails } from "@/components/chat-structured-content";
import { Check, Info, ShieldWarning, X } from "@phosphor-icons/react";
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
import { isHomeDelegationApprovalId } from "@tedix/api-contract/utils/home-delegation-approval";
import { type ApprovalCardData, resolutionNote } from "./chat-approval-data";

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
