import { Lightbulb } from "@phosphor-icons/react";
import { useQuery } from "@tanstack/react-query";
import { LoadError } from "@/components/kumo/alert";
import { Badge } from "@/components/kumo/badge";
import {
	Empty,
	EmptyDescription,
	EmptyHeader,
	EmptyMedia,
	EmptyTitle,
} from "@/components/kumo/empty";
import {
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import { ListSkeleton } from "@/components/list-skeleton";
import { useOsFormattingPreferences } from "@/lib/format";
import { isAuthorizationError } from "@/lib/orpc-error";
import {
	learningImprovementsQueryOptions,
	recurringLearningIssuesQueryOptions,
} from "@/lib/query-options/memory";
import { useOsOperationalContext } from "@/lib/use-os-preferences";
import { canReviewImprovements } from "./improvement-proposal";
import { ImprovementProposalRow } from "./improvement-proposal-row";
import { RecurringIssueRow } from "./recurring-issue-row";

function ImprovementsEmpty() {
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
