import { germanCopy } from "@/shared/os-copy-de";
import { WorkItemReadinessSchema } from "@tedix/api-contract/schemas/work-readiness";
import { WorkItemLaneRetry } from "./work-item-status";
import { DecisionOutputSources } from "./cited-output";
import { CardFaceContext } from "@/components/deck-presentation-context";
import { interactionActorReference } from "@/lib/work-actor";
import {
	connectorApproval,
	connectorApprovalSummary,
	interactionCardKind,
} from "@/lib/interaction-card-kind";
import { decisionEnvelope, envelopeAnswer } from "@/lib/decision-deck";
import { DecisionEnvelopeCard } from "@/components/decision-envelope-card";
import { respondConfirmed } from "@/lib/respond-confirmed";
import { osApi } from "@/lib/api";
import type { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";
import { createElement, type ContextType, type ReactNode } from "react";
import { manualStep } from "@/components/decision-card-choices";
import { DecisionProposalBody } from "@/components/decision-proposal-body";
import { DecisionRequestReason } from "@/components/decision-card-question";
import { DecisionAttentionContext } from "@/components/decision-attention-context";
import { Skeleton } from "@/components/kumo/skeleton";
import type { DecisionCardFeedback } from "@/components/decision-card-types";
import { WorkDecisionCard } from "@/components/work-decision-card";
import { interactionSubject } from "@/lib/work-interaction-display";
import type * as z from "zod";

type InboxRow = z.infer<typeof WorkInteractionInboxRowSchema>;

export function decisionDetailPreview(
	preview: InboxRow | undefined,
	requestId: string,
) {
	return preview?.request.id === requestId && preview.latestDraft !== undefined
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
}

export function DecisionCardPreview({
	preview,
	askedBy,
	face,
	readNotice,
	readFailed,
	onDecision,
}: {
	preview: InboxRow;
	askedBy?: string;
	face: ContextType<typeof CardFaceContext>;
	readNotice: ReactNode;
	readFailed: boolean;
	onDecision: (feedback: DecisionCardFeedback) => Promise<unknown>;
}) {
	const previewDecision = decisionEnvelope(preview.request.metadata);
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
				faceContent={<DecisionRequestReason request={preview.request} />}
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
								body={previewDecision?.preview?.body ?? preview.request.prompt}
							/>
						)}
						{!readFailed && (
							<Skeleton
								className="h-4 w-28 max-w-full"
								role="status"
								aria-label={decisionText(
									germanCopy("Loading request", "Anfrage wird geladen"),
								)}
							/>
						)}
					</>
				}
				actions={[]}
				disabled
				onDecision={onDecision}
			/>
		</DecisionAttentionContext.Provider>,
	);
}

export function LaneFailureCard({
	request,
	effectiveState,
	canRespond,
	readNotice,
	onDecision,
	onNext,
	onPrevious,
}: {
	request: InboxRow["request"];
	effectiveState: string;
	canRespond: boolean;
	readNotice: ReactNode;
	onDecision: (feedback: DecisionCardFeedback) => Promise<unknown>;
	onNext?: () => void;
	onPrevious?: () => void;
}) {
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
				onDecision={onDecision}
				onNext={onNext}
				onPrevious={onPrevious}
			/>
		</CardFaceContext.Provider>
	);
}

export function DecisionEnvelopeAnswer({
	requestId,
	request,
	decision,
	source,
	readNotice,
	onAnswered,
	onNext,
	onPrevious,
}: {
	requestId: string;
	request: InboxRow["request"];
	decision: NonNullable<ReturnType<typeof decisionEnvelope>>;
	source: string;
	readNotice: ReactNode;
	onAnswered: () => void;
	onNext?: () => void;
	onPrevious?: () => void;
}) {
	return (
		<div className="grid min-w-0 gap-3">
			{readNotice}
			<DecisionEnvelopeCard
				key={request.id}
				decision={decision}
				requestSources={request.metadata?.decisionSources}
				askedBy={source}
				revisionTarget={{ requestId, version: request.version }}
				answerTarget={{
					id: request.id,
					version: request.version,
					title: interactionSubject(request),
				}}
				onNext={onNext}
				onPrevious={onPrevious}
				onDecision={async (feedback, choice, elapsedMs) => {
					const result = await respondConfirmed(
						osApi.workInteractions,
						envelopeAnswer(request, decision, feedback, choice, elapsedMs),
					);
					onAnswered();
					return result;
				}}
			/>
		</div>
	);
}
