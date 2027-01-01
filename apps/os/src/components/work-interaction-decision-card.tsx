import { germanCopy } from "@/shared/os-copy-de";
import { useMutation, useQuery } from "@tanstack/react-query";
import { useContext, useRef } from "react";
import {
	decisionAnswerInput,
	useRefreshDecisionLists,
} from "./decision-card-answer";
import {
	DecisionCardPreview,
	decisionDetailPreview,
} from "./decision-card-states";
import type { DecisionCardFeedback } from "./decision-card-types";
import { CardFaceContext } from "./deck-presentation-context";
import { Skeleton } from "./kumo/skeleton";
import {
	WorkInteractionDecisionContent,
	type WorkInteractionDecisionCardProps,
} from "./work-interaction-decision-content";
import { latestDraftOf } from "./work-interaction-draft";
import { WorkReadNotice, useWorkReadFailure } from "./work-read-region";
import { osApi } from "@/lib/api";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import { respondConfirmed } from "@/lib/respond-confirmed";
import { workRefreshOptions } from "@/lib/work-refresh";
import { decisionText } from "@/shared/os-copy-decisions";
import { Text } from "@/components/kumo/text";
import { requestCoverLine } from "@/lib/request-cover";

export function WorkInteractionDecisionCard(
	props: WorkInteractionDecisionCardProps,
) {
	const { requestId, preview, askedBy } = props;
	const optimistic = useContext(OptimisticDeckDecisionContext);
	const face = useContext(CardFaceContext);
	const shown = useRef({ requestId, at: Date.now() });
	if (shown.current.requestId !== requestId)
		shown.current = { requestId, at: Date.now() };
	const detailPreview = decisionDetailPreview(preview, requestId);
	const query = useQuery({
		...workInteractionDetailQueryOptions(requestId),
		...workRefreshOptions,
		placeholderData: detailPreview,
	});
	const detail = query.data ?? detailPreview;
	const readFailed = query.isError;
	const inRegion = useWorkReadFailure(
		readFailed
			? {
					error: query.error,
					retrying: query.isFetching,
					retry: query.refetch,
				}
			: undefined,
	);
	const readNotice = !inRegion && (
		<WorkReadNotice
			failed={readFailed}
			partial={Boolean(query.data || preview?.request.id === requestId)}
			errors={[query.error ?? query.failureReason]}
			retrying={query.isFetching}
			retry={query.refetch}
		/>
	);
	const notices = (
		<>
			{query.data?.cover && (
				<Text as="p" role="label" data-request-cover>
					{requestCoverLine(query.data.cover)}
				</Text>
			)}
			{readNotice}
		</>
	);
	const refresh = useRefreshDecisionLists();
	const respond = useMutation({
		mutationFn: async (feedback: DecisionCardFeedback) => {
			if (!detail) throw new Error("Request is not loaded");
			const result = await respondConfirmed(
				osApi.workInteractions,
				decisionAnswerInput({
					request: detail.request,
					draft: latestDraftOf(detail),
					requestId,
					feedback,
					shownAt: shown.current.at,
				}),
			);
			// The saved answer must not wait on every other list refreshing.
			if (!optimistic) void refresh();
			return result;
		},
	});
	const cancel = useMutation({
		mutationFn: async () => {
			if (!detail) throw new Error("Request is not loaded");
			await osApi.workInteractions.cancel({
				requestId,
				expectedRequestVersion: detail.request.version,
			});
			await refresh();
		},
	});
	if (!detail && preview?.request.id === requestId)
		return (
			<DecisionCardPreview
				preview={preview}
				askedBy={askedBy}
				face={face}
				readNotice={notices}
				readFailed={readFailed}
				onDecision={(feedback) => respond.mutateAsync(feedback)}
			/>
		);
	if (!detail && query.isPending)
		return (
			<div className="w-full shrink-0 p-4">
				<Skeleton
					className="h-60 w-full"
					role="status"
					aria-label={decisionText(
						germanCopy("Loading request", "Anfrage wird geladen"),
					)}
				/>
			</div>
		);
	if (!detail) return readNotice;
	return (
		<WorkInteractionDecisionContent
			{...props}
			detail={detail}
			readNotice={notices}
			responsePending={respond.isPending}
			responseError={respond.error}
			onDecision={(feedback) => respond.mutateAsync(feedback)}
			onAnswered={() => {
				if (!optimistic) void refresh();
			}}
			cancelPending={cancel.isPending}
			cancelError={cancel.error}
			onCancel={() => cancel.mutate()}
		/>
	);
}
