import { useQuery } from "@tanstack/react-query";
import { Badge } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import {
	Collection,
	PageSection,
	SectionDescription,
	SectionHeader,
	SectionHeading,
	SectionTitle,
} from "@/components/kumo/page";
import { Text } from "@/components/kumo/text";
import {
	WorkEmpty,
	WorkListSkeleton,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { sentenceCase } from "@/lib/format";
import { workApprovalsQueryOptions } from "@/lib/query-options/work";
import { sanitizeUntrustedText } from "@/lib/untrusted-text";
import { PageControls, useCursorPaging } from "./work-operations-shared";
import { WorkStartApprovalRequestForm } from "./work-start-approval-request-form";

export function WorkStartHistory() {
	const paging = useCursorPaging<{ at: string; id: string }>();
	const query = useQuery(workApprovalsQueryOptions(paging.cursor));
	// Offer the approval kinds this organization has already used.
	const authorityOptions = [
		...new Set(
			(query.data?.data ?? []).map((row) => row.proposal.authorityKey),
		),
	].map((value) => ({
		value,
		label: sentenceCase(value.replaceAll(/[._:-]/g, " ")),
	}));
	const rows = (query.data?.data ?? []).filter(
		({ effectiveStatus, canDecide }) =>
			effectiveStatus !== "pending" || !canDecide,
	);
	return (
		<PageSection
			aria-labelledby="work-start-history-title"
			className="pb-24 md:pb-8"
		>
			<SectionHeader>
				<SectionHeading>
					<SectionTitle id="work-start-history-title">
						Work start approvals
					</SectionTitle>
					<SectionDescription>
						Decisions that let a Work Item start, and requests waiting on
						someone else.
					</SectionDescription>
				</SectionHeading>
			</SectionHeader>
			{query.isPending ? (
				<WorkListSkeleton />
			) : query.isError ? (
				<WorkReadFailure
					title="Work start approvals unavailable"
					error={query.error}
					onRetry={() => query.refetch({ cancelRefetch: false })}
					retrying={query.isFetching}
				/>
			) : rows.length === 0 ? (
				<WorkEmpty
					title="No Work start approvals"
					description="Approvals a Work Item needed before it could start appear here."
				/>
			) : (
				<Collection aria-labelledby="work-start-history-title">
					{rows.map(({ proposal, effectiveStatus, workItem }) => (
						<li className="grid gap-2 px-4 py-2.5" key={proposal.id}>
							<Badge
								className="w-fit"
								variant={
									effectiveStatus === "approved"
										? "success"
										: effectiveStatus === "rejected"
											? "error"
											: effectiveStatus === "pending"
												? "outline"
												: "warning"
								}
							>
								{effectiveStatus === "pending"
									? "Waiting on someone else"
									: effectiveStatus.charAt(0).toUpperCase() +
										effectiveStatus.slice(1)}
							</Badge>
							<div className="grid min-w-0 gap-0.5">
								<Text
									as="span"
									className="break-words"
									role="body"
									tone="strong"
								>
									{sanitizeUntrustedText(
										sentenceCase(proposal.action.replaceAll(/[._:-]/g, " ")),
									)}
								</Text>
								<Text
									as="span"
									className="truncate"
									role="label"
									tone="secondary"
								>
									{workItem ? (
										<Link variant="record" href={`/work/items/${workItem.id}`}>
											{workItem.title}
										</Link>
									) : (
										"Work Item"
									)}
								</Text>
								<Text
									as="span"
									className="line-clamp-2"
									role="label"
									tone="secondary"
								>
									{sanitizeUntrustedText(proposal.requestRationale)}
								</Text>
							</div>
						</li>
					))}
				</Collection>
			)}
			<PageControls
				hasPrevious={paging.hasPrevious}
				hasNext={Boolean(query.data?.hasMore && query.data.nextCursor)}
				onPrevious={paging.reset}
				onBack={paging.previous}
				onNext={() => {
					if (query.data?.nextCursor) paging.next(query.data.nextCursor);
				}}
			/>
			<WorkStartApprovalRequestForm
				authorityOptions={authorityOptions}
				onProposed={paging.reset}
			/>
		</PageSection>
	);
}
