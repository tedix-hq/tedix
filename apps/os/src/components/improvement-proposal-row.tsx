import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	LearningImprovementProposal,
	LearningImprovementStatus,
	LearningPromotionRoute,
	LearningSubjectKind,
} from "@tedix/api-contract/schemas/learning-feedback";
import { useId, useState } from "react";
import { Alert } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import { Label } from "@/components/kumo/label";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { osApi } from "@/lib/api";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { errorMessage, isAuthorizationError } from "@/lib/orpc-error";
import { osQuery } from "@/lib/os-query-options";
import { learningFeedbackSummaryQueryOptions } from "@/lib/query-options/memory";
import { absoluteTime, relativeTime } from "@/lib/time";
import { PROPOSAL_STATUS, proposalOutcome } from "./improvement-proposal";

const SUBJECT_LABEL: Record<LearningSubjectKind, string> = {
	memory_fact: "Memory fact",
	directive: "Directive",
	skill: "Skill",
	harness_version: "Harness version",
	workflow: "Workflow",
};

const PROMOTION_ROUTE_LABEL: Record<LearningPromotionRoute, string> = {
	memory_fact_governance: "memory review",
	directive_governance: "directive review",
	skill_workshop: "the skill workshop",
	harness_promotion: "harness promotion",
	workflow_improvement: "workflow review",
};

const TERMINAL_STATUSES = new Set<LearningImprovementStatus>([
	"approved_for_handoff",
	"rejected",
]);

function ProposalEvaluation({
	proposal,
}: {
	proposal: LearningImprovementProposal;
}) {
	useOsFormattingPreferences();
	const outcome = proposalOutcome(proposal);
	const summary = useQuery({
		...learningFeedbackSummaryQueryOptions({
			subjectKind: proposal.subjectKind,
			subjectId: proposal.subjectId,
			issueKey: proposal.issueKey,
		}),
		enabled: outcome !== "unmeasured",
		staleTime: 60_000,
	});
	// The summary reads the latest measurements; show its rates only when they
	// are the exact pair the proposal was evaluated against.
	const pinned =
		summary.data?.baseline?.measurementId === proposal.baselineMeasurementId &&
		summary.data?.followup?.measurementId === proposal.followupMeasurementId
			? summary.data
			: null;

	return (
		<div data-slot="proposal-evaluation" className="grid gap-0.5">
			<Text as="span" role="label" tone="secondary">
				{outcome === "unmeasured"
					? "Not measured yet. Approval needs a follow-up showing this problem recurs less often."
					: outcome === "helped" || (outcome === "measured" && pinned?.improved)
						? "Measured: the problem recurs less often since this change."
						: outcome === "not_yet" || pinned?.improved === false
							? "Measured: no improvement yet."
							: "Measured."}
				{pinned?.baseline && pinned.followup
					? ` Recurrence went from ${formatPercent(pinned.baseline.recurrenceRate)} to ${formatPercent(pinned.followup.recurrenceRate)}.`
					: ""}
			</Text>
			{outcome !== "unmeasured" && summary.isError ? (
				<Alert
					variant="destructive"
					description={errorMessage(
						summary.error,
						"Measurement details could not be loaded.",
					)}
					action={
						<Button
							type="button"
							size="sm"
							variant="outline"
							disabled={summary.isFetching}
							onClick={() => void summary.refetch()}
						>
							Try again
						</Button>
					}
				/>
			) : null}
			{proposal.evaluationNote ? (
				<Text as="span" role="label" tone="secondary">
					Evaluation note: {proposal.evaluationNote}
				</Text>
			) : null}
		</div>
	);
}

function ProposalReview({
	proposal,
}: {
	proposal: LearningImprovementProposal;
}) {
	const reasonId = useId();
	const queryClient = useQueryClient();
	const [reason, setReason] = useState("");
	const review = useMutation({
		mutationFn: (decision: "approve" | "reject") =>
			osApi.learningFeedback.reviewImprovement({
				proposalId: proposal.id,
				decision,
				reason: reason.trim(),
			}),
		onSettled: () =>
			queryClient.invalidateQueries({
				queryKey: osQuery.learningFeedback.key(),
			}),
	});
	const canApprove = proposal.status === "ready_for_review";
	const hasReason = reason.trim().length > 0;

	return (
		<div data-slot="proposal-review" className="grid gap-1.5">
			<Label htmlFor={reasonId}>Reason</Label>
			<Textarea
				id={reasonId}
				value={reason}
				maxLength={4000}
				placeholder="Why approve or reject this change?"
				onChange={(event) => setReason(event.target.value)}
				disabled={review.isPending}
			/>
			<div className="flex flex-wrap items-center gap-2">
				<Button
					type="button"
					disabled={!canApprove || !hasReason}
					loading={review.isPending && review.variables === "approve"}
					onClick={() => review.mutate("approve")}
				>
					Approve
				</Button>
				<Button
					type="button"
					variant="outline"
					disabled={!hasReason}
					loading={review.isPending && review.variables === "reject"}
					onClick={() => review.mutate("reject")}
				>
					Reject
				</Button>
				{!canApprove ? (
					<Text as="span" role="label" tone="secondary">
						You can approve once measurement shows it helped.
					</Text>
				) : null}
			</div>
			{review.isError ? (
				<Alert variant="destructive" data-slot="review-error">
					{isAuthorizationError(review.error)
						? "Only a signed-in owner or admin can review proposals."
						: errorMessage(review.error, "The review was not saved.")}
				</Alert>
			) : null}
		</div>
	);
}

export function ImprovementProposalRow({
	proposal,
	canReview,
}: {
	proposal: LearningImprovementProposal;
	canReview: boolean;
}) {
	useOsFormattingPreferences();
	const status = PROPOSAL_STATUS[proposal.status];
	const reviewed = TERMINAL_STATUSES.has(proposal.status);
	return (
		<li
			data-proposal={proposal.id}
			data-status={proposal.status}
			className="grid min-w-0 gap-1.5 rounded-lg px-3 py-2"
		>
			<span className="flex min-w-0 flex-wrap items-center gap-1.5">
				<Badge variant={status.variant}>{status.label}</Badge>
				<Text
					as="strong"
					role="body"
					tone="strong"
					weight="medium"
					className="min-w-0 truncate"
				>
					{SUBJECT_LABEL[proposal.subjectKind]}: {proposal.subjectId}
				</Text>
			</span>
			<Text role="body" className="m-0 whitespace-pre-wrap">
				{proposal.recommendation}
			</Text>
			<Text as="span" role="label" tone="secondary">
				For {proposal.issueKey} ·{" "}
				{formatCount(proposal.evidenceEventIds.length)} evidence{" "}
				{proposal.evidenceEventIds.length === 1 ? "event" : "events"} · proposed
				by {proposal.proposedByType.replaceAll("_", " ")}{" "}
				<time
					dateTime={proposal.createdAt}
					title={absoluteTime(proposal.createdAt)}
				>
					{relativeTime(proposal.createdAt)}
				</time>
			</Text>
			<ProposalEvaluation proposal={proposal} />
			{reviewed ? (
				<div data-slot="proposal-decision" className="grid gap-0.5">
					<Text as="span" role="label" tone="secondary">
						{proposal.status === "approved_for_handoff"
							? `Approved${proposal.reviewedAt ? ` ${relativeTime(proposal.reviewedAt)}` : ""}. It still goes through ${PROMOTION_ROUTE_LABEL[proposal.promotionRoute]} before it takes effect.`
							: `Rejected${proposal.reviewedAt ? ` ${relativeTime(proposal.reviewedAt)}` : ""}.`}
					</Text>
					{proposal.reviewReason ? (
						<Text as="span" role="label" tone="secondary">
							Reason: {proposal.reviewReason}
						</Text>
					) : null}
				</div>
			) : canReview ? (
				<ProposalReview proposal={proposal} />
			) : (
				<Text as="span" role="label" tone="secondary">
					Only owners and admins can approve or reject proposals.
				</Text>
			)}
		</li>
	);
}
