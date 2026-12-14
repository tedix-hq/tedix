import { Lightbulb } from "@phosphor-icons/react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
	LearningImprovementProposal,
	LearningImprovementStatus,
	LearningPromotionRoute,
	LearningSubjectKind,
	RecurringLearningIssue,
} from "@tedix/api-contract/schemas/learning-feedback";
import { useId, useState } from "react";
import { Alert, LoadError } from "@/components/kumo/alert";
import { Badge, type BadgeVariant } from "@/components/kumo/badge";
import { Button } from "@/components/kumo/button";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import { Label } from "@/components/kumo/label";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { ListSkeleton } from "@/components/list-skeleton";
import { osApi } from "@/lib/api";
import {
	formatCount,
	formatPercent,
	useOsFormattingPreferences,
} from "@/lib/format";
import { errorMessage, isAuthorizationError } from "@/lib/orpc-error";
import {
	learningFeedbackSummaryQueryOptions,
	learningImprovementsQueryOptions,
	recurringLearningIssuesQueryOptions,
} from "@/lib/query-options/memory";
import { osQuery } from "@/lib/os-query-options";
import { absoluteDate, absoluteTime, relativeTime } from "@/lib/time";
import { useOsOperationalContext } from "@/lib/use-os-preferences";

// ---------------------------------------------------------------------------
// Labels (exported for tests)
// ---------------------------------------------------------------------------

export const PROPOSAL_STATUS: Record<
	LearningImprovementStatus,
	{ label: string; variant: BadgeVariant }
> = {
	proposed: { label: "Proposed", variant: "outline" },
	evaluating: { label: "Being measured", variant: "info" },
	ready_for_review: { label: "Ready for review", variant: "warning" },
	approved_for_handoff: { label: "Approved", variant: "success" },
	rejected: { label: "Rejected", variant: "secondary" },
};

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

/** Roles the API lets review a proposal (`tedis:update` is admin-tier). */
export function canReviewImprovements(role: string | null | undefined) {
	return role === "owner" || role === "admin";
}

/**
 * What measurement says about a proposal so far. The API moves a proposal to
 * `ready_for_review` only when the pinned follow-up shows the issue recurring
 * less often than the baseline (and approval needs that state), so a measured
 * proposal still `evaluating` did not help yet. A rejection can happen at any
 * measured state, so its status alone says nothing about the result.
 */
export function proposalOutcome(
	proposal: Pick<
		LearningImprovementProposal,
		"status" | "baselineMeasurementId" | "followupMeasurementId"
	>,
): "unmeasured" | "helped" | "not_yet" | "measured" {
	if (!proposal.baselineMeasurementId || !proposal.followupMeasurementId) {
		return "unmeasured";
	}
	switch (proposal.status) {
		case "ready_for_review":
		case "approved_for_handoff":
			return "helped";
		case "evaluating":
			return "not_yet";
		default:
			return "measured";
	}
}

function eventKindSummary(eventKinds: Record<string, number>): string {
	return Object.entries(eventKinds)
		.filter(([, count]) => count > 0)
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.map(
			([kind, count]) => `${formatCount(count)} ${kind.replaceAll("_", " ")}`,
		)
		.join(", ");
}

// ---------------------------------------------------------------------------
// Recurring issue group
// ---------------------------------------------------------------------------

export function RecurringIssueRow({
	issue,
	proposalCount,
}: {
	issue: RecurringLearningIssue;
	proposalCount: number;
}) {
	useOsFormattingPreferences();
	return (
		<li
			data-issue={issue.issueKey}
			className="grid min-w-0 gap-1 rounded-lg px-3 py-2"
		>
			<span className="flex min-w-0 flex-wrap items-center gap-1.5">
				<Badge variant={issue.eligible ? "warning" : "outline"}>
					{issue.eligible ? "Recurring" : "Watching"}
				</Badge>
				<Text
					as="strong"
					role="body"
					tone="strong"
					weight="medium"
					className="min-w-0 truncate"
				>
					{issue.issueKey}
				</Text>
			</span>
			<Text as="span" role="label" tone="secondary" className="tabular-nums">
				{formatCount(issue.negativeCount)} of{" "}
				{formatCount(issue.occurrenceCount)} interactions went badly (
				{eventKindSummary(issue.eventKinds)}) ·{" "}
				{formatCount(issue.uniqueActorCount)}{" "}
				{issue.uniqueActorCount === 1 ? "person" : "people"} ·{" "}
				{absoluteDate(issue.firstOccurredAt)} to{" "}
				{absoluteDate(issue.lastOccurredAt)} ·{" "}
				{proposalCount === 0
					? "no proposal yet"
					: `${formatCount(proposalCount)} ${proposalCount === 1 ? "proposal" : "proposals"}`}
			</Text>
		</li>
	);
}

// ---------------------------------------------------------------------------
// Proposal
// ---------------------------------------------------------------------------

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

export function ImprovementsEmpty() {
	return (
		<Empty appearance="quiet">
			<EmptyHeader>
				<EmptyMedia variant="icon">
					<Lightbulb size={20} />
				</EmptyMedia>
				<EmptyTitle>No recurring problems yet</EmptyTitle>
				<EmptyDescription>
					When people edit, undo or redo this tedi's work for the same reason at
					least three times, the problem shows up here with any changes proposed
					to fix it.
				</EmptyDescription>
			</EmptyHeader>
		</Empty>
	);
}

// ---------------------------------------------------------------------------
// Section component
// ---------------------------------------------------------------------------

/**
 * Recurring bad interactions with this tedi and the improvements proposed
 * from them. Owners and admins approve or reject each proposal with a reason;
 * everyone else reads.
 */
export function LearningImprovements({ tediId }: { tediId: string }) {
	useOsFormattingPreferences();
	const role = useOsOperationalContext().data?.authority?.role;
	const canReview = canReviewImprovements(role);
	const issues = useQuery({
		...recurringLearningIssuesQueryOptions(tediId),
		staleTime: 60_000,
	});
	const proposals = useQuery({
		...learningImprovementsQueryOptions(tediId),
		staleTime: 60_000,
	});

	const issueRows = issues.data?.issues ?? [];
	const proposalRows = proposals.data?.proposals ?? [];
	const proposalCounts = new Map<string, number>();
	for (const proposal of proposalRows) {
		proposalCounts.set(
			proposal.issueKey,
			(proposalCounts.get(proposal.issueKey) ?? 0) + 1,
		);
	}
	const bothEmpty =
		issues.isSuccess &&
		proposals.isSuccess &&
		issueRows.length === 0 &&
		proposalRows.length === 0;

	return (
		<PageSection>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle>Improvements</SectionTitle>
					<SectionDescription>
						Problems that keep coming up with this tedi's work, and the changes
						proposed to fix them.
					</SectionDescription>
				</SectionHeading>
				{proposals.isSuccess ? (
					<Badge variant="secondary">{proposalRows.length}</Badge>
				) : null}
			</SectionHeader>

			{bothEmpty ? <ImprovementsEmpty /> : null}

			{!bothEmpty ? (
				<div className="grid min-w-0 gap-1.5">
					<Text as="span" role="label" tone="secondary">
						Recurring problems
					</Text>
					{issues.isPending && <ListSkeleton rows={2} />}
					{issues.isError && (
						<LoadError
							title={
								isAuthorizationError(issues.error)
									? "Recurring problems are not readable with your access"
									: "Recurring problems could not be loaded"
							}
							error={issues.error}
							onRetry={() => {
								void issues.refetch();
							}}
							retrying={issues.isFetching}
						/>
					)}
					{issues.isSuccess &&
						(issueRows.length === 0 ? (
							<Text role="body" tone="secondary" className="m-0">
								No problem has come up three or more times.
							</Text>
						) : (
							<ul className="m-0 grid list-none gap-0.5 p-0">
								{issueRows.map((issue) => (
									<RecurringIssueRow
										key={`${issue.issueKey}:${issue.scopeKind}:${issue.scopeId}`}
										issue={issue}
										proposalCount={proposalCounts.get(issue.issueKey) ?? 0}
									/>
								))}
							</ul>
						))}
				</div>
			) : null}

			{!bothEmpty ? (
				<div className="grid min-w-0 gap-1.5">
					<Text as="span" role="label" tone="secondary">
						Proposed changes
					</Text>
					{proposals.isPending && <ListSkeleton rows={2} />}
					{proposals.isError && (
						<LoadError
							title={
								isAuthorizationError(proposals.error)
									? "Proposals are not readable with your access"
									: "Proposals could not be loaded"
							}
							error={proposals.error}
							onRetry={() => {
								void proposals.refetch();
							}}
							retrying={proposals.isFetching}
						/>
					)}
					{proposals.isSuccess &&
						(proposalRows.length === 0 ? (
							<Text role="body" tone="secondary" className="m-0">
								No change has been proposed yet.
							</Text>
						) : (
							<ul className="m-0 grid list-none gap-2 p-0">
								{proposalRows.map((proposal) => (
									<ImprovementProposalRow
										key={proposal.id}
										proposal={proposal}
										canReview={canReview}
									/>
								))}
							</ul>
						))}
				</div>
			) : null}
		</PageSection>
	);
}
