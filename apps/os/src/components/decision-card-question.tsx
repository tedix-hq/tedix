import { germanCopy } from "@/shared/os-copy-de";
import { useContext } from "react";
import { WorkActorDirectoryContext } from "@/components/work-actor-avatar";
import { resolveWorkActor, workActorReference } from "@/lib/work-actor";
import { computer } from "@/lib/this-computer";
import {
	replyOnly,
	replyEffect,
} from "@tedix/api-contract/utils/decision-answer-copy";
import { DeckWhyChain } from "@/components/deck-why-chain";
import { DecisionProposalBody } from "@/components/decision-proposal-body";
import { FeedDeckDisclosure } from "@/components/feed-deck-primitives";
import { Link } from "@/components/kumo/link";
import { Surface } from "@/components/kumo/surface";
import { Text } from "@/components/kumo/text";
import { Button } from "@/components/kumo/button";
import { SendOwnershipRequest } from "@/components/send-ownership-request";
import type {
	offeredChoices,
	laneHandoffSchema,
} from "@/components/decision-card-choices";
import type { InteractionReplyDraft } from "@/components/work-interaction-draft";
import {
	connectionAccessDecision,
	type connectorApproval,
	connectorApprovalSummary,
} from "@/lib/interaction-card-kind";
import type { decisionCaptureSummary } from "@/lib/work-interaction-display";
import { errorMessage } from "@/lib/orpc-error";
import { plainDecisionText } from "@/lib/plain-decision-text";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";
import type { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import type { WorkInteractionInboxRowSchema } from "@tedix/api-contract/schemas/work-interaction-queries";
import type { WorkProposalMetadataSchema } from "@tedix/api-contract/schemas/work-proposals";
import type * as z from "zod";

type InteractionRequest = z.infer<
	typeof WorkInteractionInboxRowSchema
>["request"];

export function DecisionRequestReason({
	request,
}: {
	request: InteractionRequest;
}) {
	const reason = request.metadata?.reason;
	if (
		(request.kind !== "question" && request.kind !== "input") ||
		typeof reason !== "string" ||
		!reason.trim()
	)
		return null;
	return (
		<Text data-why-me>
			<strong>{decisionText(germanCopy("Why you:", "Warum du:"))}</strong>{" "}
			{plainDecisionText(reason)}
		</Text>
	);
}

export function DecisionCardQuestion({
	request,
	effectiveState,
	canRespond,
	choices,
	capture,
	presentation,
	plan,
	draft,
	drafterName,
	ownershipRecipients,
	ownershipRoute,
	handoff,
	lane,
	reminder,
	approval,
	loginRecovery,
	sourceCopy,
	outboundBody,
	pastDeadline,
	source,
}: {
	request: InteractionRequest;
	effectiveState: string;
	canRespond: boolean;
	choices: z.infer<typeof offeredChoices>;
	capture: ReturnType<typeof decisionCaptureSummary>;
	presentation: z.infer<typeof DecisionCardPresentationSchema> | undefined;
	plan: z.infer<typeof WorkProposalMetadataSchema>["proposal"] | undefined;
	draft: InteractionReplyDraft | null;
	drafterName?: string;
	ownershipRecipients?: { id: string; label: string }[];
	ownershipRoute?: { recipientName: string | null };
	handoff?: z.infer<typeof laneHandoffSchema>;
	lane: boolean;
	reminder: unknown;
	approval: ReturnType<typeof connectorApproval>;
	loginRecovery: boolean;
	sourceCopy: boolean;
	outboundBody?: string;
	pastDeadline: boolean;
	source: string;
}) {
	const access = connectionAccessDecision(request);
	const directory = useContext(WorkActorDirectoryContext);
	const waitingForAnswerFrom =
		request.requestedFromType === "user" && request.requestedFromId
			? `This request is for ${
					resolveWorkActor(
						workActorReference("user", request.requestedFromId),
						"someone else",
						directory,
					).label
				}. Only they can answer it.`
			: "Someone else needs to answer this request.";
	const reply = !access && !sourceCopy && replyOnly(request);
	return (
		<div className="grid gap-3">
			{!canRespond && effectiveState === "open" && !ownershipRoute && (
				<p role="status">{waitingForAnswerFrom}</p>
			)}
			{capture?.attention === "fyi" ? (
				<p>
					{decisionText(
						germanCopy(
							"Update: nothing needed from you",
							"Aktualisierung: Du musst nichts tun",
						),
					)}
				</p>
			) : capture?.urgency === "now" ? (
				<p className="text-kumo-danger">{capture.reasons.join(" · ")}</p>
			) : capture?.urgency === "later" ? (
				<p className="text-kumo-subtle">
					{decisionText(germanCopy("Can wait", "Kann warten"))}
				</p>
			) : null}
			{pastDeadline && <p role="status">{OS_COPY.decisionDeck.revalidate}</p>}
			{ownershipRecipients && (
				<SendOwnershipRequest
					key={`${request.id}:${request.version}`}
					requestId={request.id}
					version={request.version}
					recipients={ownershipRecipients}
				/>
			)}
			{ownershipRoute &&
				(canRespond && effectiveState === "open" && request.workItemId ? (
					<Link href={`/work/items/${request.workItemId}`}>
						Open task to choose an owner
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
					Open the original request to take the next step. This reminder grants
					no access or approval.
				</p>
			) : loginRecovery ? (
				<p>
					Open the Tedix app on that {computer} and sign in again to keep tasks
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
						Done records that you completed this step. Snooze 1 day postpones
						the reminder.
					</p>
				</>
			) : approval ? (
				<>
					<p className="fd-card-summary">
						{connectorApprovalSummary(request, source)}{" "}
						<strong className="break-all">{approval.operation}</strong>
						{presentation?.version === 2 &&
						presentation.effectStatus === "unknown"
							? " The effect is unknown."
							: null}
					</p>
					<FeedDeckDisclosure title={OS_COPY.feed.details} keepMounted={false}>
						<p className="whitespace-pre-wrap break-words">{request.prompt}</p>
					</FeedDeckDisclosure>
				</>
			) : reply ? (
				<>
					<DecisionProposalBody
						key={request.id}
						body={
							request.kind === "input" &&
							typeof request.metadata.cardContent === "string"
								? request.metadata.cardContent
								: request.prompt
						}
					/>
					<p>{presentation?.body ?? replyEffect(request)}</p>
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
				/>
			) : (
				// Without a summary, keep the asker's words intact.
				<>
					{request.kind !== "question" &&
					request.kind !== "input" &&
					typeof request.metadata.reason === "string" &&
					request.metadata.reason.trim() ? (
						<p className="fd-card-summary">
							{plainDecisionText(request.metadata.reason)}
						</p>
					) : null}
					{request.prompt ? (
						<DecisionProposalBody key={request.id} body={request.prompt} />
					) : null}
				</>
			)}
			{presentation && !reply && !approval && (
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
	);
}

export function DecisionCardWhy({
	request,
	effectiveState,
	canCancel,
	approval,
	draft,
	capture,
	responses,
	cancelPending,
	cancelError,
	onCancel,
}: {
	request: InteractionRequest;
	effectiveState: string;
	canCancel: boolean;
	approval: ReturnType<typeof connectorApproval>;
	draft: InteractionReplyDraft | null;
	capture: ReturnType<typeof decisionCaptureSummary>;
	responses: { id: string; body: string }[];
	cancelPending: boolean;
	cancelError: unknown;
	onCancel: () => void;
}) {
	return (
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
					{decisionText("Codex receives your answer with its next prompt.")}
				</p>
			) : null}
			<Link href={`/work/interactions/${request.id}`}>
				{decisionText(
					germanCopy("Open request history", "Anfrageverlauf öffnen"),
				)}
			</Link>

			{canCancel && effectiveState === "open" ? (
				<Button
					className="w-fit"
					variant="ghost"
					disabled={cancelPending}
					onClick={() => onCancel()}
				>
					{decisionText(germanCopy("Cancel request", "Anfrage zurückziehen"))}
				</Button>
			) : null}
			{cancelError ? (
				<p role="alert">
					{errorMessage(cancelError, "The request could not be cancelled.")}
				</p>
			) : null}
			{responses.map((response) => (
				<p key={response.id} className="whitespace-pre-wrap">
					{response.body}
				</p>
			))}
		</div>
	);
}
