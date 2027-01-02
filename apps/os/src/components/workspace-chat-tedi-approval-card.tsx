import { LIVE_QUERY_META } from "@/lib/live-meta";
import { ShieldCheck } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ApprovalRequest } from "@tedix/api-contract/contracts/tedi-approvals";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import {
	ownerToolExecutionOutcome,
	parseOwnerToolExecution,
} from "@tedix/api-contract/utils/owner-tool-execution";
import { useState } from "react";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { CodeBlock } from "@/components/kumo/code";
import { Skeleton } from "@/components/kumo/skeleton";
import { Text } from "@/components/kumo/text";
import { decisionReason } from "@/components/activity-history-approval-entries";
import { ChatCard } from "@/components/workspace-chat-card";
import { WithdrawApproval } from "@/components/withdraw-approval";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import type { ChatTediApproval } from "@/lib/workspace-chat-state";

/** Tedix's own approval list, for a request that came without a link. */
const APPROVALS_PAGE = "/work?tab=needs-you&type=approvals";

/** The request's page in Tedix's approvals; only a web or in-app address. */
export function tediApprovalHref(url: string | null): string {
	if (!url) return APPROVALS_PAGE;
	if (url.startsWith("/") && !url.startsWith("//")) return url;
	try {
		const parsed = new URL(url);
		return parsed.protocol === "https:" || parsed.protocol === "http:"
			? parsed.href
			: APPROVALS_PAGE;
	} catch {
		return APPROVALS_PAGE;
	}
}

export function TediApprovalCard({
	request,
	viewOnly = false,
}: {
	request: ChatTediApproval;
	viewOnly?: boolean;
}) {
	const client = useQueryClient();
	const [review, setReview] = useState<ApprovalRequest | null>(null);
	const isGmailDraft = /^google_gmail(?:_tedix)?\.create_draft$/.test(
		request.tool,
	);
	const approval = useQuery({
		...osQuery.tediApprovals.getById.queryOptions({
			input: { id: request.approvalId },
		}),
		meta: LIVE_QUERY_META,
		refetchOnMount: "always",
		refetchOnWindowFocus: "always",
		refetchInterval: (query) => {
			const approval = query.state.data;
			if (!isGmailDraft) return false;
			const execution = approval?.payload.execution;
			const status = isRecord(execution) ? execution.status : undefined;
			if (query.state.status === "error" || !approval) return false;
			return approval.status === "approved" &&
				!approval.review.timeout.expired &&
				(status === undefined || status === "queued" || status === "running")
				? 3_000
				: false;
		},
	});
	const detail = approval.data;
	const reviewHash =
		!viewOnly &&
		!approval.isError &&
		detail?.status === "pending" &&
		Date.parse(detail.expiresAt) > Date.now()
			? detail.providerReviewHash
			: undefined;
	const approve = useMutation({
		retry: false,
		mutationFn: (expectedCanonicalInputHash: string) =>
			osApi.tediApprovals.resolve({
				id: request.approvalId,
				status: "approved",
				resolution: "Approved in chat after reviewing the exact provider call.",
				expectedCanonicalInputHash,
			}),
		onSuccess: () => setReview(null),
		onSettled: () =>
			client.invalidateQueries({ queryKey: osQueryKeys.approvals() }),
	});
	const reason = detail?.status === "rejected" ? decisionReason(detail) : null;
	const execution = detail?.payload.execution;
	const target = detail?.payload.target;
	const outcome =
		detail?.status === "approved" && detail.actionType === "mcp.tool_call"
			? ownerToolExecutionOutcome(parseOwnerToolExecution(execution))
			: null;
	const reviewedTarget = review?.payload.target;
	const reviewIsCurrent =
		!!reviewHash && reviewHash === review?.providerReviewHash;
	const confirmedDraft =
		detail?.status === "approved" &&
		detail.actionType === "mcp.tool_call" &&
		isRecord(target) &&
		target.providerId === "google-gmail" &&
		target.mcpToolName === "create_draft" &&
		isRecord(execution) &&
		execution.status === "executed";
	// An agent call can execute in the approver's mailbox. Only show the link
	// when that mailbox belongs to the requester whom the receipt API serves.
	const approver = detail?.resolvedBy?.replace(/^user:/, "");
	const mayReadDraft =
		confirmedDraft &&
		(!detail.payload.requestingAgent ||
			approver === detail.payload.initiatedByUserId);
	const provenance = useQuery({
		...osQuery.tediApprovals.getProvenance.queryOptions({
			input: {
				approvalRequestId: request.approvalId,
				executionReceipts: { limit: 3 },
			},
		}),
		enabled: Boolean(mayReadDraft),
		refetchOnMount: "always",
		refetchOnWindowFocus: "always",
		// The execution status is committed immediately before its receipt.
		refetchInterval: (query) =>
			query.state.status === "success" &&
			!query.state.data?.executionReceipts.records.some(
				(receipt) => receipt.outcome === "succeeded",
			) &&
			Date.now() - approval.dataUpdatedAt < 30_000
				? 3_000
				: false,
	});
	const receipt = provenance.data?.executionReceipts.records.findLast(
		(record) => record.outcome === "succeeded",
	);
	const draftUrl =
		mayReadDraft && receipt?.outcome === "succeeded"
			? gmailDraftHref(receipt.observedResult.result)
			: null;
	const waiting =
		!detail || (detail.status === "pending" && !detail.review.timeout.expired);
	const failedRead = approval.isError
		? approval
		: mayReadDraft && provenance.isError
			? provenance
			: undefined;
	const loading = approval.isLoading || (mayReadDraft && provenance.isLoading);
	return (
		<ChatCard
			attention={waiting}
			data-testid="workspace-chat-tedi-approval"
			icon={<ShieldCheck />}
			title={
				confirmedDraft
					? "Gmail draft saved"
					: waiting
						? "Waiting for approval"
						: detail.status === "cancelled"
							? "Request withdrawn"
							: isGmailDraft
								? "Gmail draft approval"
								: detail.status === "approved"
									? "Request approved"
									: detail.status === "rejected"
										? "Request declined"
										: "Request expired"
			}
			status={
				<Badge
					variant="secondary"
					className="min-w-0 max-w-1/2"
					title={request.tool}
				>
					<span className="truncate">{request.tool}</span>
				</Badge>
			}
			actions={
				<>
					{reviewHash && detail ? (
						<Button
							type="button"
							size="sm"
							disabled={approve.isPending}
							onClick={() => {
								approve.reset();
								setReview(detail);
							}}
						>
							Review request
						</Button>
					) : null}
					{!viewOnly && detail?.canWithdraw ? (
						<WithdrawApproval id={request.approvalId} />
					) : null}
					<Button
						size="sm"
						render={
							draftUrl ? (
								<a href={draftUrl} target="_blank" rel="noreferrer" />
							) : (
								<a
									href={tediApprovalHref(request.url)}
									data-testid="workspace-chat-tedi-approval-link"
								/>
							)
						}
					>
						{draftUrl ? "Open Gmail draft" : "Open approval"}
					</Button>
				</>
			}
		>
			<Text role="body">{request.description}</Text>
			{detail?.status === "pending" && detail.approvalBlocker ? (
				<Text role="caption" tone="secondary">
					{detail.approvalBlocker}
				</Text>
			) : null}
			{reason ? (
				<Text role="body">Reason: {sanitizeUntrustedText(reason)}</Text>
			) : null}
			<div
				className="flex flex-wrap items-center gap-x-2 gap-y-1 empty:contents"
				role="status"
			>
				{outcome ? (
					<Text role="caption">{sanitizeUntrustedText(outcome)}</Text>
				) : null}
				{failedRead ? (
					<>
						<Text role="caption" tone="error">
							{failedRead === approval
								? "Could not load approval."
								: "Could not load the Gmail draft link."}
						</Text>
						<Button
							size="xs"
							variant="secondary"
							disabled={failedRead.isFetching}
							onClick={() => void failedRead.refetch()}
						>
							Try again
						</Button>
					</>
				) : null}
			</div>
			{!failedRead && loading ? (
				<Skeleton
					className="h-4 w-28 max-w-full"
					role="status"
					aria-label={
						approval.isLoading
							? "Loading approval…"
							: "Loading Gmail draft link…"
					}
				/>
			) : null}
			<ConfirmDialog
				open={review !== null}
				onOpenChange={(open) => {
					if (!open) setReview(null);
				}}
				title="Approve this provider request?"
				description="Approving once allows this exact call to run using the existing connection."
				confirmLabel="Approve once"
				pendingLabel="Approving…"
				isPending={approve.isPending}
				confirmDisabled={!reviewIsCurrent}
				error={approve.error}
				onConfirm={() => {
					if (reviewIsCurrent) approve.mutate(reviewHash);
				}}
			>
				{review ? (
					<div className="grid min-w-0 gap-2">
						<Text role="body">{review.description}</Text>
						{isRecord(reviewedTarget) ? (
							<Text role="label">
								{[reviewedTarget.providerId, reviewedTarget.mcpToolName]
									.filter((part): part is string => typeof part === "string")
									.join(" · ")}
							</Text>
						) : null}
						<Text role="label">Tool arguments</Text>
						<CodeBlock
							lang="json"
							className="max-h-60 overflow-auto"
							code={JSON.stringify(review.payload.args, null, 2)}
						/>
						{!reviewIsCurrent && !approve.isPending && !approve.isError ? (
							<Text role="caption" tone="secondary">
								This request changed or is no longer available. Close this
								review and check the card again.
							</Text>
						) : null}
					</div>
				) : null}
			</ConfirmDialog>
		</ChatCard>
	);
}

function gmailDraftHref(result: unknown): string | null {
	if (
		!isRecord(result) ||
		typeof result.id !== "string" ||
		!result.id ||
		typeof result.viewUrl !== "string"
	)
		return null;
	try {
		const url = new URL(result.viewUrl);
		return url.origin === "https://mail.google.com" &&
			url.pathname.startsWith("/mail/") &&
			!url.username &&
			!url.password
			? url.href
			: null;
	} catch {
		return null;
	}
}
