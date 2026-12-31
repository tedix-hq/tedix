import { germanCopy } from "@/shared/os-copy-de";
import { useOsLocale } from "@/lib/use-os-locale";
import {
	WorkEmpty,
	WorkReadFailure,
} from "@/components/work-surface-primitives";
import { latestDraftOf } from "@/components/work-interaction-draft";
import { interactionSubject } from "@/lib/work-interaction-display";
import { resolvingResponseOf } from "@/lib/decision-outcome";
import { useQuery } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { focusWhenDropped } from "@/lib/focus-when-dropped";
import { WorkInteractionDecisionCard } from "@/components/work-interaction-decision-card";
import { SharedQuestionSummary } from "@/components/shared-question-summary";
import { Link } from "@/components/kumo/link";
import {
	DetailFact,
	DetailFacts,
	DetailLayout,
} from "@/components/kumo/page-shell";
import { Skeleton } from "@/components/kumo/skeleton";
import { RequestSkeleton } from "@/components/work-route-pending";
import { isNotFoundError } from "@/lib/orpc-error";
import { WorkQueueBack } from "@/components/work-queue-back";
import { workRefreshOptions } from "@/lib/work-refresh";
import { sentenceCase } from "@/lib/format";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import { useDocumentTitle } from "@/lib/use-document-title";
import { usePushConversation } from "@/lib/use-push-conversation";
import { CopyRequestLink, requestStatus } from "@/components/request-rows";
import {
	namedWorkPrincipal,
	useWorkPrincipalNames,
	answerDeliveryLine,
} from "./work-operations-shared";

export function WorkInteractionPage({ requestId }: { requestId: string }) {
	useOsLocale();
	const visibilityRef = usePushConversation<HTMLElement>(
		`work-interaction:${requestId}`,
	);
	const query = useQuery({
		...workInteractionDetailQueryOptions(requestId),
		...workRefreshOptions,
	});
	const detail = query.data;
	const request = detail?.request;
	const openRequest = useRef<string | undefined>(undefined);
	const state = detail?.effectiveState;
	useEffect(() => {
		const wasOpen = openRequest.current === requestId;
		openRequest.current = state === "open" ? requestId : undefined;
		if (wasOpen && state && state !== "open") return focusWhenDropped();
	}, [requestId, state]);
	const names = useWorkPrincipalNames(request?.orgId);
	const draft = latestDraftOf(detail);
	const title = request ? interactionSubject(request) : undefined;
	useDocumentTitle(title ? `${title} · Needs you` : "Needs you · Work");

	const notFound = isNotFoundError(query.error);
	return (
		<DetailLayout
			ref={visibilityRef}
			back={<WorkQueueBack />}
			title={title}
			isPending={query.isPending}
			error={
				!request && !query.isPending ? (
					notFound || !query.error ? (
						<WorkEmpty
							title={germanCopy("Request not found", "Anfrage nicht gefunden")}
							description={germanCopy(
								"Go back to Needs you to open another request.",
								"Gehe zu „Wartet auf dich“ zurück, um eine andere Anfrage zu öffnen.",
							)}
						/>
					) : (
						<WorkReadFailure
							title={germanCopy(
								"Request unavailable",
								"Anfrage nicht verfügbar",
							)}
							error={query.error}
							onRetry={() => query.refetch()}
							retrying={query.isFetching}
						/>
					)
				) : undefined
			}
			status={
				detail &&
				!detail.questionGroup &&
				requestStatus(
					detail.request,
					detail.effectiveState,
					resolvingResponseOf(detail),
				)
			}
			meta={
				request && (
					<li>
						{request.kind === "question"
							? germanCopy("Question", "Frage")
							: sentenceCase(request.kind)}
					</li>
				)
			}
			menu={request && <CopyRequestLink id={request.id} />}
			menuLabel={germanCopy("Request actions", "Anfrageaktionen")}
			summaryLabel={germanCopy("Request details", "Anfragedetails")}
			summary={
				request ? (
					<DetailFacts>
						<DetailFact label={germanCopy("Requested from", "Gerichtet an")}>
							{namedWorkPrincipal(
								request.requestedFromType,
								request.requestedFromId,
								names,
							)}
						</DetailFact>
						{request.workItemId ? (
							<DetailFact label={germanCopy("Task", "Aufgabe")}>
								<Link
									variant="record"
									className="tap-target-y"
									href={`/work/items/${request.workItemId}`}
								>
									{germanCopy("Open linked Work", "Verknüpfte Aufgabe öffnen")}
								</Link>
							</DetailFact>
						) : request.caseId ? (
							<DetailFact label={germanCopy("Work group", "Aufgabengruppe")}>
								<Link
									variant="record"
									className="tap-target-y"
									href={`/work/cases/${request.caseId}`}
								>
									{germanCopy("Open work group", "Aufgabengruppe öffnen")}
								</Link>
							</DetailFact>
						) : request.projectId ? (
							<DetailFact label={germanCopy("Project", "Projekt")}>
								<Link
									variant="record"
									className="tap-target-y"
									href={`/work/projects/${request.projectId}`}
								>
									{germanCopy("Open project", "Projekt öffnen")}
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
				<div className="feed-deck fd-deck mx-auto grid w-full min-w-0 gap-4">
					{detail?.questionGroup && request.workItemId && (
						<SharedQuestionSummary
							group={detail.questionGroup}
							workItemId={request.workItemId}
							requestId={requestId}
							senderId={request.creatorId}
							names={names}
						/>
					)}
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
