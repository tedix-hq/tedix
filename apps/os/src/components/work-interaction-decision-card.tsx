import { DecisionOutputSources } from "./cited-output";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import { laneRunnerAsker } from "@tedix/api-contract/utils/lane-runner-asker";
import { CardFaceContext } from "@/components/deck-presentation-context";
import { interactionActorReference } from "@/lib/work-actor";
import {
	WorkReadNotice,
	useWorkReadFailure,
} from "@/components/work-read-region";
import { workRefreshOptions } from "@/lib/work-refresh";
import { connectorApproval } from "@/lib/interaction-card-kind";
import { decisionEnvelope, decisionDeadlinePassed } from "@/lib/decision-deck";
import { decisionOutcome } from "@/lib/decision-outcome";
import { respondConfirmed } from "@/lib/respond-confirmed";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import type { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import { createElement, useContext, useRef } from "react";
import { OutboundCard } from "@/components/outbound-card";
import { useMutation, useQuery } from "@tanstack/react-query";
import * as z from "zod";
import {
	decisionCardAsker,
	decisionCardPresentation,
	decisionNextAction,
} from "@/components/decision-card-copy";
import {
	DecisionCardPreview,
	DecisionEnvelopeAnswer,
	LaneFailureCard,
	decisionDetailPreview,
} from "@/components/decision-card-states";
import {
	decisionCardActions,
	manualStep,
	offeredChoices,
} from "@/components/decision-card-choices";
import {
	decisionAnswerInput,
	useRefreshDecisionLists,
} from "@/components/decision-card-answer";
import {
	DecisionCardQuestion,
	DecisionCardWhy,
} from "@/components/decision-card-question";
import { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-proposals";
import { Button } from "@/components/kumo/button";
import { Skeleton } from "@/components/kumo/skeleton";
import type { DecisionCardFeedback } from "@/components/decision-card-types";
import { WorkDecisionCard } from "@/components/work-decision-card";
import { latestDraftOf } from "@/components/work-interaction-draft";
import { rowReviewSpec } from "@tedix/api-contract/utils/row-review";
import { WorkRowReviewCard } from "@/components/work-row-review-card";
import { osApi } from "@/lib/api";
import { workInteractionDetailQueryOptions } from "@/lib/query-options/work-operations";
import {
	decisionCaptureSummary,
	interactionSubject,
} from "@/lib/work-interaction-display";

export function WorkInteractionDecisionCard({
	requestId,
	preview,
	askedBy,
	drafterName,
	deliveryText,
	pageTitle,
	autoFocus,
	onNext,
	onPrevious,
}: {
	requestId: string;
	preview?: z.infer<typeof WorkInteractionInboxRowSchema>;
	askedBy?: string;
	drafterName?: string;
	deliveryText?: string;
	pageTitle?: string;
	autoFocus?: boolean;
	onNext?: () => void;
	onPrevious?: () => void;
}) {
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
				readNotice={readNotice}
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
					aria-label={decisionText("Loading request")}
				/>
			</div>
		);
	if (!detail) return readNotice;
	const { request, effectiveState, canRespond, canCancel, responses } = detail;
	if (
		request.creatorType === "system" &&
		request.metadata.source === "lane-failure-limit"
	)
		return (
			<LaneFailureCard
				request={request}
				effectiveState={effectiveState}
				canRespond={canRespond}
				readNotice={readNotice}
				onDecision={(feedback) => respond.mutateAsync(feedback)}
				onNext={onNext}
				onPrevious={onPrevious}
			/>
		);
	const ownershipRoute = z
		.object({ recipientName: z.string().nullable() })
		.safeParse(request.metadata.ownershipRoute).data;
	const outcome = decisionOutcome(request, effectiveState);
	const rowReview = rowReviewSpec(request.metadata);
	if (rowReview && effectiveState === "open" && canRespond)
		return (
			<WorkRowReviewCard
				key={`${request.id}:${request.version}`}
				requestId={request.id}
				requestVersion={request.version}
				spec={rowReview}
				title={request.subject}
				askedBy={askedBy ?? preview?.askedBy ?? OS_COPY.feed.actors.user}
				onNext={onNext}
				onPrevious={onPrevious}
			/>
		);
	const sourceCopy = manualStep(request.metadata);
	const loginRecovery = request.metadata?.source === "stored-login-renewal";
	const secureConnection = credentialCard(
		`${request.subject} ${request.prompt}`,
		request.metadata,
	);
	if (request.metadata?.schema === "tedix.outbound.v1" && request.workItemId)
		return createElement(
			CardFaceContext.Provider,
			{ value: sourceCopy ? null : face },
			<OutboundCard
				workItemId={request.workItemId}
				preview={preview?.outbound}
				presentation={
					sourceCopy
						? undefined
						: DecisionCardPresentationSchema.safeParse(
								request.metadata.cardPresentation,
							).data
				}
				autoFocus={autoFocus}
				onNext={onNext}
				onPrevious={onPrevious}
			/>,
		);
	const choices = offeredChoices.parse(request.metadata ?? {});
	const presentation = decisionCardPresentation(request, sourceCopy);
	const capture = decisionCaptureSummary(request.metadata);
	const decision = decisionEnvelope(request.metadata);
	const outboundBody =
		decision?.kind === "outbound" ? decision.preview?.body : undefined;
	const runner = laneRunnerAsker(request.metadata);
	const source = decisionCardAsker(request, capture, runner, askedBy);
	// A card whose answers do the thing offers exactly those answers wherever
	// it is opened; a typed answer would run none of them.
	if (
		decision?.options.some((option) => option.effect) &&
		effectiveState === "open" &&
		canRespond
	)
		return (
			<DecisionEnvelopeAnswer
				requestId={requestId}
				request={request}
				decision={decision}
				source={source}
				readNotice={readNotice}
				onAnswered={() => {
					if (!optimistic) void refresh();
				}}
				onNext={onNext}
				onPrevious={onPrevious}
			/>
		);
	const draft = latestDraftOf(detail);
	const proposal = request.kind === "handoff";
	const plan = proposal
		? WorkProposalMetadataSchema.safeParse(request.metadata).data?.proposal
		: undefined;
	const approval = connectorApproval(request.metadata);
	const handoff = choices.laneHandoff ?? choices.followThrough?.laneHandoff;
	const lane = request.kind === "question" && Boolean(handoff);
	const reminder = choices.laneNudge;
	const nextAction = decisionNextAction(request, choices, loginRecovery);
	const pastDeadline =
		effectiveState === "open" && decisionDeadlinePassed(request, new Date());
	const active =
		canRespond &&
		(effectiveState === "open" ||
			(!approval &&
				request.kind === "question" &&
				effectiveState === "resolved"));
	const actions = decisionCardActions({
		approval,
		lane,
		proposal,
		choices,
		draft,
		decision,
	});
	return createElement(
		CardFaceContext.Provider,
		{ value: sourceCopy ? null : face },
		<div className="grid min-w-0 gap-3">
			{readNotice}
			{deliveryText ? <p className="text-kumo-subtle">{deliveryText}</p> : null}
			<WorkDecisionCard
				autoFocus={autoFocus}
				connectionSettings={secureConnection}
				revisionTarget={
					!secureConnection &&
					!sourceCopy &&
					!approval &&
					(request.creatorType === "tedi" ||
						request.creatorType === "external_agent") &&
					(["question", "input"].includes(request.kind) || Boolean(plan))
						? { requestId, version: request.version }
						: undefined
				}
				key={`${request.id}:${effectiveState}`}
				pageTitle={pageTitle}
				kind={
					approval
						? "approval"
						: proposal
							? "proposal"
							: choices.decisionCard || lane
								? "decision"
								: "question"
				}
				title={
					sourceCopy
						? request.subject
						: (presentation?.title ?? interactionSubject(request))
				}
				askedBy={source}
				actor={interactionActorReference(request, preview?.creatorHarness)}
				askerActor={runner ? { type: "system", id: null } : undefined}
				source={{
					channel: "Decision capture",
					capturedAt: request.requestedAt,
					evidenceUrl: `/work/interactions/${request.id}`,
				}}
				citedSources={
					<DecisionOutputSources
						sources={decision?.sources}
						requestSources={request.metadata?.decisionSources}
					/>
				}
				at={request.requestedAt}
				content={
					<DecisionCardQuestion
						request={request}
						effectiveState={effectiveState}
						canRespond={canRespond}
						outcome={outcome}
						choices={choices}
						capture={capture}
						decision={decision}
						presentation={presentation}
						plan={plan}
						draft={draft}
						drafterName={drafterName}
						ownershipRecipients={query.data?.ownershipRecipients}
						ownershipRoute={ownershipRoute}
						handoff={handoff}
						lane={lane}
						reminder={reminder}
						approval={approval}
						loginRecovery={loginRecovery}
						sourceCopy={sourceCopy}
						outboundBody={outboundBody}
						pastDeadline={pastDeadline}
						source={source}
					/>
				}
				why={
					<DecisionCardWhy
						request={request}
						effectiveState={effectiveState}
						canCancel={canCancel}
						approval={approval}
						draft={draft}
						capture={capture}
						responses={responses.data}
						cancelPending={cancel.isPending}
						cancelError={cancel.error}
						onCancel={() => cancel.mutate()}
					/>
				}
				actions={reminder || choices.externalAction || !active ? [] : actions}
				agentDetails={sourceCopy || approval ? undefined : request.prompt}
				suggestedAnswers={choices.suggestedAnswers}
				initialAnswer={draft && draft.delivery !== "auto" ? draft.body : ""}
				disabled={!active || Boolean(reminder || choices.externalAction)}
				pending={respond.isPending}
				onDecision={(feedback) => respond.mutateAsync(feedback)}
				onNext={onNext}
				onPrevious={onPrevious}
			/>
			{nextAction && active ? (
				<Button
					className="w-fit"
					render={
						<a
							href={nextAction.url}
							target={reminder ? undefined : "_blank"}
							rel={reminder ? undefined : "noopener noreferrer"}
						/>
					}
				>
					{nextAction.label}
				</Button>
			) : null}
		</div>,
	);
}
