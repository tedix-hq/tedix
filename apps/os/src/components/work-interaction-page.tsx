import {
	WorkEmpty,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { latestDraftOf } from "@/components/work-interaction-draft";
import { interactionSubject } from "@/lib/work-interaction-display";
import { useQuery } from "@tanstack/react-query";
import { WorkInteractionDecisionCard } from "@/components/work-interaction-decision-card";
import { Link } from "@/components/kumo/link";
import { OsRouterLink } from "@/components/kumo/link-provider";
import {
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { isNotFoundError } from "@/lib/orpc-error";
import { workRefreshOptions } from "@/lib/work-refresh";
import { PageBack } from "@/components/kumo/page";
import { sentenceCase } from "@/lib/format";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import { openedFromQueue, workQueueReturn } from "@/lib/work-queue-return";
import { useDocumentTitle } from "@/lib/use-document-title";
import { usePushConversation } from "@/lib/use-push-conversation";
import { CopyRequestLink, requestStatus } from "@/components/request-rows";
import {
	namedWorkPrincipal,
	useWorkPrincipalNames,
	answerDeliveryLine,
} from "./work-operations-shared";

/**
 * Back to the Work list the person came from, with its tab and filters. Opened
 * straight from that list, it steps back in history so the list keeps its
 * scroll position; opened from a shared link, it goes to Needs you.
 */
function RequestBack() {
	const queue = workQueueReturn();
	return (
		<PageBack
			render={
				<OsRouterLink
					href={queue.href}
					onClick={(event) => {
						if (
							event.button !== 0 ||
							event.metaKey ||
							event.ctrlKey ||
							event.shiftKey ||
							event.altKey ||
							!openedFromQueue(queue.index)
						)
							return;
						event.preventDefault();
						window.history.back();
					}}
				/>
			}
		>
			{queue.label}
		</PageBack>
	);
}

function RequestSkeleton() {
	return (
		<Skeleton
			className="h-60 w-full"
			role="status"
			aria-label="Loading request"
		/>
	);
}

export function WorkInteractionPending() {
	return (
		<DetailLayout
			back={<RequestBack />}
			isPending
			summary={<Skeleton className="h-36 w-full" />}
		>
			<RequestSkeleton />
		</DetailLayout>
	);
}

export function WorkInteractionPage({ requestId }: { requestId: string }) {
	const visibilityRef = usePushConversation<HTMLElement>(
		`work-interaction:${requestId}`,
	);
	const query = useQuery({
		...workInteractionDetailQueryOptions(requestId),
		...workRefreshOptions,
	});
	const detail = query.data;
	const request = detail?.request;
	const names = useWorkPrincipalNames(request?.orgId);
	const draft = latestDraftOf(detail);
	const title = request ? interactionSubject(request) : undefined;
	useDocumentTitle(title ? `${title} · Needs you` : "Needs you · Work");

	const notFound = isNotFoundError(query.error);
	return (
		<DetailLayout
			ref={visibilityRef}
			back={<RequestBack />}
			title={title}
			isPending={query.isPending}
			error={
				!request && !query.isPending ? (
					notFound || !query.error ? (
						<WorkEmpty
							title="Request not found"
							description="Go back to Needs you to open another request."
						/>
					) : (
						<WorkReadFailure
							title="Request unavailable"
							error={query.error}
							onRetry={() => query.refetch()}
							retrying={query.isFetching}
						/>
					)
				) : undefined
			}
			status={detail && requestStatus(detail.request, detail.effectiveState)}
			meta={request && <li>{sentenceCase(request.kind)}</li>}
			menu={request && <CopyRequestLink id={request.id} />}
			menuLabel="Request actions"
			summaryLabel="Request details"
			summary={
				request ? (
					<DetailFacts>
						<DetailFact label="Requested from">
							{namedWorkPrincipal(
								request.requestedFromType,
								request.requestedFromId,
								names,
							)}
						</DetailFact>
						{request.workItemId ? (
							<DetailFact label="Work Item">
								<Link
									variant="record"
									className="tap-target-y"
									href={`/work/items/${request.workItemId}`}
								>
									Open linked Work
								</Link>
							</DetailFact>
						) : request.caseId ? (
							<DetailFact label="Work group">
								<Link
									variant="record"
									className="tap-target-y"
									href={`/work/cases/${request.caseId}`}
								>
									Open work group
								</Link>
							</DetailFact>
						) : request.projectId ? (
							<DetailFact label="Project">
								<Link
									variant="record"
									className="tap-target-y"
									href={`/work/projects/${request.projectId}`}
								>
									Open project
								</Link>
							</DetailFact>
						) : null}
					</DetailFacts>
				) : query.isPending ? (
					<Skeleton className="h-36 w-full" />
				) : undefined
			}
		>
			{request ? (
				<div className="feed-deck fd-deck mx-auto grid w-full min-w-0">
					<WorkInteractionDecisionCard
						deliveryText={answerDeliveryLine(request.metadata)?.text}
						requestId={requestId}
						pageTitle={title}
						askedBy={names.get(`${request.creatorType}:${request.creatorId}`)}
						drafterName={
							draft ? names.get(`tedi:${draft.drafterId}`) : undefined
						}
					/>
				</div>
			) : query.isPending ? (
				<RequestSkeleton />
			) : null}
		</DetailLayout>
	);
}
