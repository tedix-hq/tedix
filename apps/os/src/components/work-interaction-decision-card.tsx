import { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import { WorkItemLaneRetry } from "./work-item-status";
import { DecisionOutputSources } from "./cited-output";
import { errorMessage } from "@/lib/orpc-error";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import { laneRunnerAsker } from "@tedix/api-contract/utils/lane-runner-asker";
import { CardFaceContext } from "@/components/deck-presentation-context";
import { DeckWhyChain } from "@/components/deck-why-chain";
import { interactionActorReference } from "@/lib/work-actor";
import { FeedDeckDisclosure } from "@/components/feed-deck-primitives";
import {
	WorkReadNotice,
	useWorkReadFailure,
} from "@/components/work-read-region";
import { workRefreshOptions } from "@/lib/work-refresh";
import {
	connectorApproval,
	connectorApprovalSummary,
	interactionCardKind,
} from "@/lib/interaction-card-kind";
import {
	decisionEnvelope,
	decisionDeadlinePassed,
	envelopeAnswer,
} from "@/lib/decision-deck";
import { DecisionEnvelopeCard } from "@/components/decision-envelope-card";
import { decisionOutcome } from "@/lib/decision-outcome";
import { respondConfirmed } from "@/lib/respond-confirmed";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import type { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interactions";
import { OS_COPY, decisionText } from "@/shared/os-copy";
import { renderDecisionCardDates } from "@tedix/api-contract/utils/decision-card-copy";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import { createElement, useContext, useRef, useState } from "react";
import { OutboundCard } from "@/components/outbound-card";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import * as z from "zod";
import { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-interactions";
import { DecisionProposalBody } from "@/components/decision-proposal-body";
import {
	plainDecisionSource,
	plainDecisionText,
} from "@/lib/plain-decision-text";
import { DecisionAttentionContext } from "@/components/decision-attention-context";
import { Button } from "@/components/kumo/button";
import { Link } from "@/components/kumo/link";
import { Skeleton } from "@/components/kumo/skeleton";
import { Surface } from "@/components/kumo/surface";
import {
	WorkDecisionCard,
	type DecisionCardAction,
	type DecisionCardFeedback,
} from "@/components/work-decision-card";
import {
	draftAnswerMetadata,
	latestDraftOf,
} from "@/components/work-interaction-draft";
import { rowReviewSpec } from "@tedix/api-contract/utils/row-review";
import { WorkRowReviewCard } from "@/components/work-row-review-card";
import { OperationPicker } from "@/components/work-operations-shared";
import { osApi } from "@/lib/api";
import { osQuery, osQueryKeys } from "@/lib/os-query-options";
import {
	workAttentionQueryOptions,
	workSchedulerQueryOptions,
	workInteractionDetailQueryOptions,
} from "@/lib/query-options/work-operations";
import {
	decisionCaptureSummary,
	interactionSubject,
} from "@/lib/work-interaction-display";

const laneHandoffSchema = z.object({
	nextClick: z.string().optional(),
});
const offeredChoices = z.object({
	laneNudge: z.object({ requestId: z.uuid() }).optional().catch(undefined),
	laneHandoff: laneHandoffSchema.optional().catch(undefined),
	followThrough: z
		.object({ laneHandoff: laneHandoffSchema.optional() })
		.optional()
		.catch(undefined),
	suggestedAnswers: z
		.array(z.string().trim().min(1).max(300))
		.max(8)
		.optional()
		.catch(undefined),
	decisionCard: z
		.object({
			kind: z.literal("decision").optional(),
			recommendedOptionId: z.string().optional(),
			options: z
				.array(
					z.object({
						id: z.string().min(1).max(100),
						label: z.string().min(1).max(300),
						body: z.string().max(4000).optional(),
					}),
				)
				.min(2)
				.max(4),
		})
		.optional()
		.catch(undefined),
	externalAction: z
		.object({
			label: z.string().min(1).max(120),
			url: z.url().refine((value) => {
				const url = new URL(value);
				return url.protocol === "https:" && !url.username && !url.password;
			}),
		})
		.optional()
		.catch(undefined),
});

function SendOwnershipRequest({
	requestId,
	version,
	recipients,
}: {
	requestId: string;
	version: number;
	recipients: { id: string; label: string }[];
}) {
	const client = useQueryClient();
	const [recipientId, setRecipientId] = useState("");
	const send = useMutation({
		mutationFn: (id: string) =>
			osApi.workInteractions.routeOwnershipRequest({
				requestId,
				expectedRequestVersion: version,
				recipientId: id,
			}),
		onSuccess: (request) => {
			client.setQueryData(
				workInteractionDetailQueryOptions(requestId).queryKey,
				(detail) =>
					detail && detail.request.version < request.version
						? { ...detail, request, ownershipRecipients: undefined }
						: detail,
			);
			return client.invalidateQueries({
				queryKey: osQuery.workInteractions.key({ type: "query" }),
			});
		},
	});
	if (!recipients.length)
		return (
			<p>No active organization owner or admin can receive this request.</p>
		);
	const options = recipients.map(({ id, label }) => ({ value: id, label }));
	return (
		<div className="grid gap-2">
			<div className="flex flex-wrap items-center gap-2">
				<OperationPicker
					label="Send to…"
					options={options}
					value={recipientId}
					onSelect={setRecipientId}
				/>
				<Button
					disabled={
						!options.some(({ value }) => value === recipientId) ||
						send.isPending
					}
					onClick={() => send.mutate(recipientId)}
				>
					{send.isPending ? "Sending…" : "Send request"}
				</Button>
			</div>
			{send.error && (
				<p role="alert">
					{errorMessage(send.error, "The response could not be sent.")}
				</p>
			)}
		</div>
	);
}

function manualStep(metadata: unknown) {
	const choices = offeredChoices.parse(metadata ?? {});
	return Boolean(
		choices.laneNudge ||
		choices.laneHandoff ||
		choices.followThrough?.laneHandoff,
	);
}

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
	const client = useQueryClient();
	const optimistic = useContext(OptimisticDeckDecisionContext);
	const face = useContext(CardFaceContext);
	const shown = useRef({ requestId, at: Date.now() });
	if (shown.current.requestId !== requestId)
		shown.current = { requestId, at: Date.now() };
	const detailPreview =
		preview?.request.id === requestId && preview.latestDraft !== undefined
			? {
					request: preview.request,
					effectiveState: preview.effectiveState,
					canRespond: preview.canRespond,
					canCancel: preview.canCancel,
					latestDraft: preview.latestDraft,
					responses: {
						data: [],
						nextCursor: null,
						hasMore: preview.responseCount > 0,
					},
				}
			: undefined;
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
	const refresh = () =>
		Promise.all([
			client.invalidateQueries({
				queryKey: osQuery.workInteractions.key({ type: "query" }),
			}),
			client.invalidateQueries({ queryKey: osQuery.learningFeedback.key() }),
			client.invalidateQueries({
				queryKey: workSchedulerQueryOptions().queryKey,
			}),
			client.invalidateQueries({
				queryKey: osQuery.workItems.key({ type: "query" }),
			}),
			client.invalidateQueries(workAttentionQueryOptions()),
			client.invalidateQueries({
				queryKey: osQueryKeys.agentSessionRequests(),
			}),
		]);
	const respond = useMutation({
		mutationFn: async (feedback: DecisionCardFeedback) => {
			if (!detail) throw new Error("Request is not loaded");
			const { request } = detail;
			const proposal = request.kind === "handoff";
			const deferred = proposal && feedback.action === "not-now";
			const draft = latestDraftOf(detail);
			const offered = offeredChoices.parse(request.metadata ?? {});
			const lane =
				request.kind === "question" &&
				Boolean(offered.laneHandoff ?? offered.followThrough?.laneHandoff);
			const option = offered.decisionCard?.options.find(
				(choice) => choice.id === feedback.action,
			);
			const approval = connectorApproval(request.metadata);
			const body = approval
				? `${feedback.action === "approve" ? "Approve" : "Do not approve"} ${approval.operation} for ${approval.target}.`
				: lane
					? feedback.action === "done"
						? "Done."
						: "Snoozed for one day."
					: proposal
						? feedback.action === "start"
							? "Yes, start."
							: deferred
								? "Not now."
								: "Never suggest this again."
						: feedback.signal === "rejected"
							? "No / Not needed."
							: (option?.body ?? option?.label ?? feedback.body);
			const result = await respondConfirmed(osApi.workInteractions, {
				requestId,
				expectedRequestVersion: request.version,
				responseKind: proposal
					? feedback.action === "start"
						? "handoff_accepted"
						: "handoff_declined"
					: request.kind === "input"
						? "input_provided"
						: request.kind === "coordination"
							? "coordination_update"
							: "answer",
				body,
				resolvesRequest: !deferred && !(lane && feedback.action === "snooze"),
				...(feedback.reviewedChangesThrough
					? { reviewedChangesThrough: feedback.reviewedChangesThrough }
					: {}),
				metadata: {
					elapsedMs: Date.now() - shown.current.at,
					cardAction: feedback.action,
					decisionClass:
						decisionEnvelope(request.metadata)?.classId ??
						(typeof request.metadata?.decisionClass === "string"
							? request.metadata.decisionClass
							: request.kind),
					decisionChoice:
						deferred || feedback.action === "snooze"
							? "later"
							: feedback.signal === "rejected"
								? "reject"
								: feedback.signal === "edited"
									? "change"
									: "approve",
					...(feedback.signal === "edited" ? { editedBody: body } : {}),
					...(lane ? { laneAction: feedback.action } : {}),
					feedbackSignal:
						feedback.signal === "rejected"
							? "rejected"
							: draft
								? body === draft.body
									? "approve-as-is"
									: "edited"
								: feedback.signal,
					...(feedback.reason ? { feedbackReason: feedback.reason } : {}),
					...(feedback.feedback ? { feedbackText: feedback.feedback } : {}),
					...(feedback.originalBody
						? { originalBody: feedback.originalBody }
						: {}),
					...(draft && feedback.signal !== "rejected"
						? draftAnswerMetadata(draft, body)
						: {}),
					source: "os-decision-card",
				},
			});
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
	const previewDecision = preview
		? decisionEnvelope(preview.request.metadata)
		: null;
	if (!detail && preview?.request.id === requestId)
		return createElement(
			CardFaceContext.Provider,
			{ value: manualStep(preview.request.metadata) ? null : face },
			<DecisionAttentionContext.Provider value={null}>
				{readNotice}
				<WorkDecisionCard
					kind={interactionCardKind(preview.request)}
					title={
						manualStep(preview.request.metadata)
							? preview.request.subject
							: interactionSubject(preview.request)
					}
					askedBy={askedBy ?? preview.askedBy ?? OS_COPY.feed.actors.user}
					actor={interactionActorReference(
						preview.request,
						preview.creatorHarness,
					)}
					source={{
						channel: "Decision capture",
						capturedAt: preview.request.requestedAt,
						evidenceUrl: `/work/interactions/${preview.request.id}`,
					}}
					citedSources={
						<DecisionOutputSources
							sources={previewDecision?.sources}
							requestSources={preview.request.metadata?.decisionSources}
						/>
					}
					at={preview.request.requestedAt}
					content={
						<>
							{connectorApproval(preview.request.metadata) ? (
								<p>
									{connectorApprovalSummary(
										preview.request,
										askedBy ??
											preview.askedBy ??
											OS_COPY.decisionDeck.approvalActor,
									)}
								</p>
							) : (
								<DecisionProposalBody
									body={
										previewDecision?.preview?.body ?? preview.request.prompt
									}
									inline={previewDecision?.kind === "outbound"}
								/>
							)}
							{!readFailed && (
								<p role="status">{decisionText("Loading request")}</p>
							)}
						</>
					}
					actions={[]}
					disabled
					onDecision={(feedback) => respond.mutateAsync(feedback)}
				/>
			</DecisionAttentionContext.Provider>,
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
	) {
		const retry = WorkItemReadinessSchema.shape.laneRetry.safeParse(
			request.metadata.laneRetry,
		).data;
		return (
			<CardFaceContext.Provider value={null}>
				{readNotice}
				<WorkDecisionCard
					kind="decision"
					title={interactionSubject(request)}
					askedBy="Tedix"
					allowEdits={false}
					at={request.requestedAt}
					content={
						request.workItemId && retry ? (
							<WorkItemLaneRetry
								key={retry.attemptId}
								itemId={request.workItemId}
								retry={retry}
								canDecide={effectiveState === "open" && canRespond}
							/>
						) : (
							<DecisionProposalBody body={request.prompt} />
						)
					}
					actions={[]}
					onDecision={(feedback) => respond.mutateAsync(feedback)}
					onNext={onNext}
					onPrevious={onPrevious}
				/>
			</CardFaceContext.Provider>
		);
	}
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
	const storedPresentation = sourceCopy
		? undefined
		: DecisionCardPresentationSchema.safeParse(
				request.metadata?.cardPresentation,
			).data;
	const presentation = storedPresentation
		? renderDecisionCardDates(
				storedPresentation,
				[request.dueAt, request.expiresAt].filter((date): date is string =>
					Boolean(date),
				),
			)
		: undefined;
	const capture = decisionCaptureSummary(request.metadata);
	const decision = decisionEnvelope(request.metadata);
	const outboundBody =
		decision?.kind === "outbound" ? decision.preview?.body : undefined;
	const runner = laneRunnerAsker(request.metadata);
	const source =
		runner ??
		(capture?.source?.includes("Codex")
			? "Codex"
			: capture?.source?.includes("Claude Code")
				? "Claude Code"
				: undefined) ??
		(typeof request.metadata?.originChatId === "string" &&
		request.metadata?.agentHarness === "codex"
			? "Codex"
			: undefined) ??
		(typeof request.metadata?.originChatTitle === "string"
			? request.metadata.originChatTitle
			: (askedBy ??
				(request.creatorType === "system"
					? "System"
					: request.creatorType === "tedi"
						? "Your tedi"
						: "Your agent")));
	// A card whose answers do the thing offers exactly those answers wherever
	// it is opened; a typed answer would run none of them.
	if (
		decision?.options.some((option) => option.effect) &&
		effectiveState === "open" &&
		canRespond
	)
		return (
			<div className="grid min-w-0 gap-3">
				{readNotice}
				<DecisionEnvelopeCard
					key={request.id}
					decision={decision}
					requestSources={request.metadata?.decisionSources}
					askedBy={source}
					revisionTarget={{ requestId, version: request.version }}
					onNext={onNext}
					onPrevious={onPrevious}
					onDecision={async (feedback, choice, elapsedMs) => {
						const result = await respondConfirmed(
							osApi.workInteractions,
							envelopeAnswer(request, decision, feedback, choice, elapsedMs),
						);
						if (!optimistic) void refresh();
						return result;
					}}
				/>
			</div>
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
	const recoveryLink = new URL("tedix://reconnect");
	if (loginRecovery) {
		for (const key of ["workspace", "machine"] as const) {
			const value = request.metadata[key];
			if (typeof value === "string" && value.length <= 256)
				recoveryLink.searchParams.set(key, value);
		}
	}
	const nextAction = reminder
		? {
				label: "Open original request",
				url: `/work/interactions/${reminder.requestId}`,
			}
		: loginRecovery
			? { label: "Sign in again in Tedix", url: recoveryLink.href }
			: choices.externalAction;
	const pastDeadline =
		effectiveState === "open" && decisionDeadlinePassed(request, new Date());
	const active =
		canRespond &&
		(effectiveState === "open" ||
			(!approval &&
				request.kind === "question" &&
				effectiveState === "resolved"));
	const actions: DecisionCardAction[] = approval
		? [
				{ id: "approve", label: decisionText("Approve"), intent: "approve" },
				{ id: "reject", label: "No / Not needed", intent: "reject" },
				{
					id: "delegate",
					label: decisionText("Decide for me"),
					intent: "delegate",
					disabled: true,
				},
			]
		: lane
			? [
					{ id: "done", label: decisionText("Done"), intent: "approve" },
					{
						id: "snooze",
						label: decisionText("Snooze 1 day"),
						intent: "reject",
					},
				]
			: proposal
				? [
						{
							id: "start",
							label: decisionText("Yes, start"),
							intent: "approve",
						},
						{ id: "not-now", label: decisionText("Not now"), intent: "reject" },
						{ id: "never", label: decisionText("Never"), intent: "reject" },
					]
				: choices.decisionCard
					? choices.decisionCard.options.map((option) => ({
							id: option.id,
							label: option.label,
							description: option.body,
							recommended:
								option.id === choices.decisionCard?.recommendedOptionId,
						}))
					: [
							{
								id: "answer",
								label:
									draft?.delivery === "auto"
										? decisionText("Override")
										: decisionText("Answer"),
								intent: "approve",
							},
						];
	if (!approval && !lane && !proposal && !choices.decisionCard) {
		const decline = decision?.options.find(
			(option) => option.intent === "reject",
		);
		const existing =
			decline && actions.find((action) => action.id === decline.id);
		if (existing) {
			existing.intent = "reject";
			existing.label = "No / Not needed";
		} else {
			let id = "not-needed";
			while (actions.some((action) => action.id === id)) id += "-no";
			actions.push({ id, label: "No / Not needed", intent: "reject" });
		}
	}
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
					<div className="grid gap-3">
						{outcome ? (
							<div role="status" data-decision-outcome>
								<p>
									{effectiveState === "resolved" && choices.externalAction
										? "Request closed"
										: outcome.line}
								</p>
								{outcome.note ? (
									<p className="text-kumo-subtle">{outcome.note}</p>
								) : null}
							</div>
						) : null}
						{capture?.attention === "fyi" ? (
							<p>{decisionText("Update: nothing needed from you")}</p>
						) : capture?.urgency === "now" ? (
							<p className="text-kumo-danger">{capture.reasons.join(" · ")}</p>
						) : capture?.urgency === "later" ? (
							<p className="text-kumo-subtle">{decisionText("Can wait")}</p>
						) : null}
						{pastDeadline && (
							<p role="status">{OS_COPY.decisionDeck.revalidate}</p>
						)}
						{query.data?.ownershipRecipients && (
							<SendOwnershipRequest
								key={`${request.id}:${request.version}`}
								requestId={request.id}
								version={request.version}
								recipients={query.data.ownershipRecipients}
							/>
						)}
						{ownershipRoute &&
							(canRespond && effectiveState === "open" && request.workItemId ? (
								<Link href={`/work/items/${request.workItemId}`}>
									Open Work Item to choose an owner
								</Link>
							) : (
								<p role="status">
									{ownershipRoute.recipientName
										? `Request sent to ${ownershipRoute.recipientName}.`
										: "Request sent."}
								</p>
							))}
						{reminder ? (
							<p>
								Open the original request to take the next step. This reminder
								grants no access or approval.
							</p>
						) : loginRecovery ? (
							<p>
								Open the Tedix app on that Mac and sign in again to keep tasks
								running.
							</p>
						) : lane ? (
							<>
								<DecisionProposalBody
									body={
										typeof request.metadata.cardContent === "string"
											? request.metadata.cardContent
											: (handoff?.nextClick ?? request.prompt)
									}
								/>
								<p>
									Done records that you completed this step. Snooze 1 day
									postpones the reminder.
								</p>
							</>
						) : approval ? (
							<>
								<p className="fd-card-summary">
									{presentation?.body ??
										connectorApprovalSummary(request, source)}
								</p>
								<FeedDeckDisclosure
									title={OS_COPY.feed.details}
									keepMounted={false}
								>
									<p className="whitespace-pre-wrap break-words">
										{request.prompt}
									</p>
								</FeedDeckDisclosure>
							</>
						) : sourceCopy ||
						  typeof request.metadata.cardContent === "string" ||
						  outboundBody ||
						  presentation ? (
							<DecisionProposalBody
								key={request.id}
								body={
									sourceCopy
										? request.prompt
										: typeof request.metadata.cardContent === "string"
											? request.metadata.cardContent
											: (outboundBody ?? presentation?.body ?? request.prompt)
								}
								inline={decision?.kind === "outbound"}
							/>
						) : (
							// No written face yet: the asker's plain reason, then the ask
							// without agent instructions; those stay in Details for agents.
							<>
								{typeof request.metadata.reason === "string" &&
								request.metadata.reason.trim() ? (
									<p className="fd-card-summary">
										{plainDecisionText(request.metadata.reason)}
									</p>
								) : null}
								{plainDecisionSource(request.prompt) ? (
									<DecisionProposalBody
										key={request.id}
										body={plainDecisionSource(request.prompt)}
									/>
								) : null}
							</>
						)}
						{presentation && (
							<p className="fd-recommendation">{presentation.recommendation}</p>
						)}
						{plan && (
							<ul className="grid gap-2">
								{[plan.item, ...plan.children].map((item) => (
									<li key={item.sourceIntentId}>
										<strong>{item.title}</strong>
										{item.description && (
											<p className="whitespace-pre-wrap">{item.description}</p>
										)}
									</li>
								))}
							</ul>
						)}
						{draft ? (
							<Surface className="grid gap-1 p-3">
								<p className="text-kumo-subtle">
									{draft.delivery === "auto"
										? "Sent automatically by"
										: "Recommended answer from"}{" "}
									{drafterName ?? "your tedi"}
								</p>
								<p className="whitespace-pre-wrap">{draft.body}</p>
							</Surface>
						) : null}
					</div>
				}
				why={
					<div className="grid gap-3">
						<DeckWhyChain cardId={request.id} />
						{approval && <p>{OS_COPY.decisionDeck.explicitApproval}</p>}
						{draft?.rationale ? <p>{draft.rationale}</p> : null}
						<p>
							{capture?.need ??
								"Your answer goes back to the agent that asked and is saved with this task."}
						</p>
						{request.metadata?.host === "codex" ||
						request.metadata?.agentHarness === "codex" ? (
							<p>
								{decisionText(
									"Codex receives your answer with its next prompt.",
								)}
							</p>
						) : null}
						<Link href={`/work/interactions/${request.id}`}>
							{decisionText("Open request history")}
						</Link>

						{canCancel && effectiveState === "open" ? (
							<Button
								className="w-fit"
								variant="ghost"
								disabled={cancel.isPending}
								onClick={() => cancel.mutate()}
							>
								{decisionText("Cancel request")}
							</Button>
						) : null}
						{cancel.error ? (
							<p role="alert">
								{errorMessage(
									cancel.error,
									"The request could not be cancelled.",
								)}
							</p>
						) : null}
						{responses.data.map((response) => (
							<p key={response.id} className="whitespace-pre-wrap">
								{response.body}
							</p>
						))}
					</div>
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
