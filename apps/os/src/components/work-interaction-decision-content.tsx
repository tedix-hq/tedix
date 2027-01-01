import { DecisionOutputSources } from "./cited-output";
import { laneRunnerAsker } from "@tedix/api-contract/utils/lane-runner-asker";
import { CardFaceContext } from "@/components/deck-presentation-context";
import { interactionActorReference } from "@/lib/work-actor";
import {
	connectionAccessDecision,
	connectionGrantEffect,
	connectorApproval,
} from "@/lib/interaction-card-kind";
import { decisionEnvelope, decisionDeadlinePassed } from "@/lib/decision-deck";
import { resolvingResponseOf } from "@/lib/decision-outcome";
import { DecisionCardOutcome } from "@/components/decision-card-outcome";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import type {
	GetWorkInteractionResultSchema,
	WorkInteractionInboxRowSchema,
} from "@tedix/api-contract/schemas/work-interaction-queries";
import { OS_COPY } from "@/shared/os-copy";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import { replyOnly } from "@tedix/api-contract/utils/decision-answer-copy";
import { createElement, useContext, useEffect, type ReactNode } from "react";
import { OutboundCard } from "@/components/outbound-card";
import * as z from "zod";
import {
	decisionCardAsker,
	decisionCardPresentation,
	decisionNextAction,
} from "@/components/decision-card-copy";
import {
	DecisionEnvelopeAnswer,
	LaneFailureCard,
} from "@/components/decision-card-states";
import {
	connectionAccessLabels,
	decisionCardActions,
	manualStep,
	offeredChoices,
	taskHandoffActions,
} from "@/components/decision-card-choices";
import {
	DecisionCardQuestion,
	DecisionCardWhy,
	DecisionRequestReason,
} from "@/components/decision-card-question";
import { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-proposals";
import { Button } from "@/components/kumo/button";
import { WorkReadFailure } from "./work-surface-primitives";
import type { DecisionCardFeedback } from "@/components/decision-card-types";
import { WorkDecisionCard } from "@/components/work-decision-card";
import { latestDraftOf } from "@/components/work-interaction-draft";
import { setUnsavedAnswer } from "@/lib/unsaved-answers";
import { rowReviewSpec } from "@tedix/api-contract/utils/row-review";
import { WorkRowReviewCard } from "@/components/work-row-review-card";
import { RecommendationReviewAnswer } from "./recommendation-review-answer";
import { RecommendationReviewSchema } from "@tedix/api-contract/schemas/os-recommendation-review";
import { CoverageHandoffSchema } from "@tedix/api-contract/schemas/coverage-handoff";
import { Badge } from "@/components/kumo/badge";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import {
	decisionCaptureSummary,
	interactionSubject,
} from "@/lib/work-interaction-display";

export type WorkInteractionDecisionCardProps = {
	requestId: string;
	preview?: z.infer<typeof WorkInteractionInboxRowSchema>;
	askedBy?: string;
	drafterName?: string;
	deliveryText?: string;
	pageTitle?: string;
	autoFocus?: boolean;
	onNext?: () => void;
	onPrevious?: () => void;
};

export function WorkInteractionDecisionContent({
	requestId,
	preview,
	askedBy,
	drafterName,
	deliveryText,
	pageTitle,
	autoFocus,
	onNext,
	onPrevious,
	detail,
	readNotice,
	responsePending,
	responseError,
	onDecision,
	onAnswered,
	cancelPending,
	cancelError,
	onCancel,
}: WorkInteractionDecisionCardProps & {
	detail: z.infer<typeof GetWorkInteractionResultSchema>;
	readNotice: ReactNode;
	responsePending: boolean;
	responseError?: Error | null;
	onDecision: (feedback: DecisionCardFeedback) => Promise<unknown>;
	onAnswered: () => void;
	cancelPending: boolean;
	cancelError: Error | null;
	onCancel: () => void;
}) {
	const face = useContext(CardFaceContext);
	const closed = detail.effectiveState !== "open";
	const closedId = closed ? detail.request.id : undefined;
	useEffect(() => {
		if (closedId) setUnsavedAnswer(closedId, null);
	}, [closedId]);
	const {
		request,
		effectiveState,
		canRespond,
		canCancel,
		responses,
		ownershipRecipients,
	} = detail;
	const outcome = (
		<DecisionCardOutcome
			request={request}
			state={effectiveState}
			response={resolvingResponseOf(detail)}
		/>
	);
	const recommendation = RecommendationReviewSchema.safeParse(
		request.metadata,
	).data;
	if (recommendation)
		return (
			<CardFaceContext.Provider value={null}>
				{readNotice}
				<WorkDecisionCard
					kind="decision"
					title={request.subject}
					pageTitle={pageTitle}
					askedBy={askedBy ?? preview?.askedBy ?? OS_COPY.feed.actors.user}
					actor={interactionActorReference(request, preview?.creatorHarness)}
					at={request.requestedAt}
					faceContent={
						<div className="grid min-w-0 gap-3">
							<p className="whitespace-pre-wrap break-words">
								{request.prompt}
							</p>
							<DecisionOutputSources sources={recommendation.decisionSources} />
							{outcome}
							{!closed && canRespond && (
								<RecommendationReviewAnswer
									key={request.id}
									pending={responsePending}
									error={responseError}
									onDecision={onDecision}
								/>
							)}
							{!closed && !canRespond && <p>Waiting for the named reviewer.</p>}
							{!closed && canCancel && (
								<Button
									variant="ghost"
									className="w-fit"
									disabled={cancelPending}
									onClick={onCancel}
								>
									Cancel request
								</Button>
							)}
							{cancelError && (
								<WorkReadFailure
									title="Request could not be cancelled"
									error={cancelError}
								/>
							)}
						</div>
					}
					disabled
					onDecision={onDecision}
					onNext={onNext}
					onPrevious={onPrevious}
				/>
			</CardFaceContext.Provider>
		);
	const coverage =
		request.kind === "coordination"
			? CoverageHandoffSchema.safeParse(request.metadata.coverageHandoff).data
			: undefined;
	if (coverage)
		return (
			<CardFaceContext.Provider value={null}>
				{readNotice}
				<WorkDecisionCard
					kind="question"
					title={request.subject}
					pageTitle={pageTitle}
					askedBy={askedBy ?? preview?.askedBy ?? OS_COPY.feed.actors.user}
					actor={interactionActorReference(request, preview?.creatorHarness)}
					at={request.requestedAt}
					faceContent={
						<div className="grid min-w-0 gap-3">
							<Text role="label">
								Coverage: <time dateTime={coverage.from}>{coverage.from}</time>
								{" through "}
								<time dateTime={coverage.through}>{coverage.through}</time>
							</Text>
							<Text role="body">
								The sender marked each item below. Opening a link uses your own
								access. Only the authorized person can make a pending decision.
							</Text>
							<ul className="grid min-w-0 gap-3">
								{coverage.items.map(({ path, title, kind, status }) => (
									<li
										key={path}
										className="flex min-w-0 flex-wrap items-center gap-x-2"
									>
										<Link
											href={path}
											variant="record"
											className="min-w-0 wrap-anywhere tap-target-y"
										>
											{title}
										</Link>
										<Text
											role="caption"
											tone="secondary"
											className="capitalize"
										>
											{kind}
										</Text>
										{status === "ready" && (
											<Badge variant="success">Ready</Badge>
										)}
										{status.startsWith("needs_access") && (
											<Badge variant="warning">Needs access</Badge>
										)}
										{status.endsWith("decision") && (
											<Badge variant="warning">Needs a decision</Badge>
										)}
									</li>
								))}
							</ul>
							{closed && resolvingResponseOf(detail) ? (
								<Text role="label">Receipt acknowledged</Text>
							) : null}
							{!closed && canRespond && (
								<Button
									className="w-fit"
									disabled={responsePending}
									onClick={() => {
										void onDecision({
											action: "received",
											signal: "answer",
											body: "Received.",
										}).then(onAnswered, () => {});
									}}
								>
									Acknowledge receipt
								</Button>
							)}
							{responseError && (
								<p role="alert">Could not acknowledge receipt. Try again.</p>
							)}
						</div>
					}
					onDecision={onDecision}
					onNext={onNext}
					onPrevious={onPrevious}
				/>
			</CardFaceContext.Provider>
		);
	if (
		request.creatorType === "system" &&
		request.metadata.source === "lane-failure-limit"
	)
		return (
			<LaneFailureCard
				request={request}
				effectiveState={effectiveState}
				canRespond={canRespond}
				readNotice={
					<>
						{readNotice}
						{outcome}
					</>
				}
				onDecision={onDecision}
				onNext={onNext}
				onPrevious={onPrevious}
			/>
		);
	const ownershipRoute = z
		.object({ recipientName: z.string().nullable() })
		.safeParse(request.metadata.ownershipRoute).data;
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
			<>
				{outcome}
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
				/>
			</>,
		);
	const choices = offeredChoices.parse(request.metadata ?? {});
	const access = connectionAccessDecision(request);
	const approval = connectorApproval(request.metadata);
	const taskHandoff =
		request.kind === "handoff" &&
		!access &&
		!approval &&
		request.metadata.source !== "work-run-block" &&
		request.metadata.schema !== "commit-handoff-v1" &&
		replyOnly(request);
	const presentation = decisionCardPresentation(
		request,
		sourceCopy || Boolean(access) || taskHandoff,
	);
	const unknownEffect =
		presentation?.version === 2 && presentation.effectStatus === "unknown";
	const capture = decisionCaptureSummary(request.metadata);
	const decision = decisionEnvelope(request.metadata);
	const outboundBody =
		decision?.kind === "outbound" ? decision.preview?.body : undefined;
	const runner = laneRunnerAsker(request.metadata);
	const source = decisionCardAsker(request, capture, runner, askedBy);
	// A card whose answers do the thing, or a prepared decision, offers exactly
	// those answers wherever it is opened, as the Needs you deck does.
	if (
		decision &&
		(decision.kind === "approval" ||
			decision.kind === "adr" ||
			decision.kind === "decision" ||
			decision.options.some((option) => option.effect)) &&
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
				onAnswered={onAnswered}
				onNext={onNext}
				onPrevious={onPrevious}
			/>
		);
	const draft = latestDraftOf(detail);
	const plan =
		request.kind === "handoff"
			? WorkProposalMetadataSchema.safeParse(request.metadata).data?.proposal
			: undefined;
	const proposal = request.kind === "handoff";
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
	const offeredActions = access
		? [
				{
					id: "start",
					label: connectionAccessLabels.start,
					intent: "approve" as const,
					description: connectionGrantEffect(access),
				},
				{
					id: "never",
					label: connectionAccessLabels.never,
					intent: "reject" as const,
					description:
						"Keeps access blocked. Choose this unless you expect this request.",
					recommended: true,
				},
			]
		: taskHandoff && !plan
			? taskHandoffActions
			: decisionCardActions({
					approval,
					lane,
					proposal,
					replyHandoff: proposal && !plan,
					explainDecline:
						request.kind === "question" || request.kind === "input",
					choices,
					draft,
					decision,
				});
	const actions = unknownEffect
		? offeredActions.map((action) => ({
				...action,
				unknownEffect: true,
				recommended: false,
			}))
		: offeredActions;
	return createElement(
		CardFaceContext.Provider,
		{ value: sourceCopy || access || taskHandoff ? null : face },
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
				answerTarget={
					closed
						? undefined
						: {
								id: request.id,
								version: request.version,
								title: interactionSubject(request),
							}
				}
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
				faceContent={
					<>
						{outcome}
						<DecisionRequestReason request={request} />
					</>
				}
				content={
					<DecisionCardQuestion
						request={request}
						effectiveState={effectiveState}
						canRespond={canRespond}
						choices={choices}
						capture={capture}
						presentation={presentation}
						plan={plan}
						draft={draft}
						drafterName={drafterName}
						ownershipRecipients={ownershipRecipients}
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
						cancelPending={cancelPending}
						cancelError={cancelError}
						onCancel={onCancel}
					/>
				}
				actions={reminder || choices.externalAction || !active ? [] : actions}
				agentDetails={sourceCopy || approval ? undefined : request.prompt}
				suggestedAnswers={unknownEffect ? undefined : choices.suggestedAnswers}
				initialAnswer={
					!unknownEffect && draft && draft.delivery !== "auto" ? draft.body : ""
				}
				disabled={!active || Boolean(reminder || choices.externalAction)}
				pending={responsePending}
				onDecision={onDecision}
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
