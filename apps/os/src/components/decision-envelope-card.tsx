import { germanCopy } from "@/shared/os-copy-de";
import { formatPercent } from "@/lib/format";
import { DecisionOutputSources } from "./cited-output";
import { useRef, useState } from "react";
import { renderCardDateText } from "@tedix/api-contract/utils/decision-card-dates";
import type { CardRevisionTarget } from "@/components/card-revision-panel";
import { DecisionProposalBody } from "@/components/decision-proposal-body";
import type { AnswerTarget } from "@/lib/unsaved-answers";
import type { DecisionEnvelope } from "@tedix/api-contract/schemas/os-decision-deck";
import type { DecisionCardFeedback } from "@/components/decision-card-types";
import { WorkDecisionCard } from "@/components/work-decision-card";
import {
	Collapsible,
	CollapsibleContent,
	CollapsibleTrigger,
} from "@/components/kumo/collapsible";
import { Text } from "@/components/kumo/text";
import { Textarea } from "@/components/kumo/textarea";
import { DecisionAlternatives } from "@/components/decision-alternatives";
import { FeedDeckDisclosure } from "@/components/feed-deck-primitives";
import { OS_COPY } from "@/shared/os-copy";
import { decisionText } from "@/shared/os-copy-decisions";

export function DecisionEnvelopeCard({
	decision,
	cardId,
	question,
	requestSources,
	askedBy,
	revisionTarget,
	answerTarget,
	disabled,
	defaultLowStakesToDelegate = true,
	onDecision,
	onNext,
	onPrevious,
}: {
	decision: DecisionEnvelope;
	cardId?: string;
	/** The request as it was written, in full. */
	question?: string;
	requestSources?: unknown;
	askedBy: string;
	revisionTarget?: CardRevisionTarget;
	answerTarget?: AnswerTarget;
	disabled?: boolean;
	defaultLowStakesToDelegate?: boolean;
	onDecision: (
		feedback: DecisionCardFeedback,
		choice: string,
		elapsedMs: number,
	) => Promise<unknown>;
	onNext?: () => void;
	onPrevious?: () => void;
}) {
	const shownAt = useRef(performance.now());
	// A delegation's Allow posts the owner's own grant, so its one-sentence
	// scope stays editable on the card face.
	const delegation = decision.options.some(
		(option) => option.effect?.kind === "delegate_work",
	);
	const defaultScope = decision.preview?.body ?? "";
	const [scope, setScope] = useState(defaultScope);
	const [permission, excerpt] = scope.split(
		/\n\s*Matched task sentences:\s*([\s\S]*)/i,
	);
	const scopeEdited = delegation && scope.trim() !== defaultScope.trim();
	const reversibility = decisionText(
		decision.reversibility === "two_way"
			? germanCopy("Easy to undo", "Leicht rückgängig zu machen")
			: decision.reversibility === "one_way"
				? germanCopy("Hard to undo", "Schwer rückgängig zu machen")
				: "Reversibility unknown",
	);
	const preferDelegation =
		defaultLowStakesToDelegate &&
		decision.reversibility === "two_way" &&
		decision.protectedEffects.length === 0 &&
		decision.kind !== "approval" &&
		decision.kind !== "outbound" &&
		decision.options.some((option) => option.intent === "delegate");
	const preview = decision.preview && !delegation ? decision.preview.body : "";
	// The card already shows its title. Keep the rest of the request verbatim.
	const prompt = question === decision.preview?.body ? "" : (question ?? "");
	const [firstParagraph, , ...questionBody] = prompt.split(/(\r?\n\s*\r?\n)/);
	const requestText =
		firstParagraph?.trim() === decision.proposal.trim()
			? questionBody.join("")
			: prompt;
	const shownQuestion =
		requestText === decision.preview?.body ? "" : requestText;
	// A request often quotes its own preview; show that text once.
	const previewInQuestion =
		shownQuestion !== "" &&
		preview.trim() !== "" &&
		shownQuestion.includes(preview.trim());
	return (
		<WorkDecisionCard
			autoFocus
			kind={decision.kind}
			title={decision.proposal}
			askedBy={askedBy}
			revisionTarget={revisionTarget}
			answerTarget={answerTarget}
			hasEdits={scopeEdited}
			body={decision.preview?.body ?? decision.recommendation}
			agentDetails={question}
			disabled={disabled}
			allowEdits={!decision.options.some((option) => option.effect)}
			citedSources={
				<DecisionOutputSources
					sources={decision.sources}
					requestSources={requestSources}
				/>
			}
			faceContent={
				<>
					{decision.expiresAt && (
						<Text>
							{OS_COPY.decisionDeck.expires(
								Math.ceil(
									(Date.parse(decision.expiresAt) - Date.now()) / 60_000,
								),
							)}
						</Text>
					)}
					{delegation && excerpt?.trim() && (
						<blockquote className="border-l-2 border-kumo-line pl-3 whitespace-pre-line">
							{excerpt.trim()}
						</blockquote>
					)}
					<Collapsible className="fd-summary-group grid gap-3">
						<dl className="fd-summary" data-risk>
							{delegation && (
								<div>
									<dt>{decisionText(germanCopy("Allowed", "Erlaubt"))}</dt>
									<dd>
										<span className="whitespace-pre-line">{permission}</span>{" "}
										<CollapsibleTrigger
											flush
											className="fd-summary-edit inline min-h-0 align-baseline max-sm:min-h-0 coarse:min-h-0"
											aria-label={decisionText(
												germanCopy("Edit permission", "Berechtigung ändern"),
											)}
											disabled={disabled}
										>
											{decisionText(germanCopy("Edit", "Bearbeiten"))}
										</CollapsibleTrigger>
									</dd>
								</div>
							)}
							<div>
								<dt>{decisionText(germanCopy("Undo", "Rückgängig machen"))}</dt>
								<dd>{reversibility}</dd>
							</div>
							{decision.blastRadius && (
								<div>
									<dt>
										{decisionText(
											germanCopy("If wrong", "Bei einer Fehlentscheidung"),
										)}
									</dt>
									<dd>{renderCardDateText(decision.blastRadius)}</dd>
								</div>
							)}
						</dl>
						{delegation && (
							<CollapsibleContent keepMounted>
								<Textarea
									aria-label={decisionText(
										germanCopy("Edit permission", "Berechtigung ändern"),
									)}
									rows={4}
									maxLength={500}
									value={scope}
									disabled={disabled}
									onChange={(event) => setScope(event.target.value)}
								/>
							</CollapsibleContent>
						)}
					</Collapsible>
				</>
			}
			content={
				<div className="grid min-w-0 gap-3 break-words">
					{shownQuestion && <DecisionProposalBody body={shownQuestion} />}
					{preview && !previewInQuestion && (
						<DecisionProposalBody body={preview} />
					)}
					{(!decision.preview || delegation) && (
						<Text className="fd-card-summary">
							{renderCardDateText(decision.whyNow)}
						</Text>
					)}
					<Text className="fd-recommendation">
						{renderCardDateText(decision.recommendation)}
					</Text>
					<FeedDeckDisclosure title={OS_COPY.feed.details}>
						<Text>
							<strong>
								{decisionText(germanCopy("Why now:", "Warum jetzt:"))}
							</strong>{" "}
							{renderCardDateText(decision.whyNow)}
						</Text>
						<Text>
							{decision.confidence !== null &&
								`${decisionText(germanCopy("Confidence:", "Sicherheit:"))} ${formatPercent(decision.confidence)} · `}
							{decisionText(germanCopy("Waiting:", "Wartet:"))}{" "}
							{renderCardDateText(decision.costOfWaiting)}
						</Text>
					</FeedDeckDisclosure>
					{decision.nobodyOn && <Text>{OS_COPY.decisionDeck.nobodyOn}</Text>}
				</div>
			}
			why={
				<div className="grid min-w-0 gap-3 break-words">
					<Text>{decision.reasoning}</Text>
					{decision.lessons.length ? (
						decision.lessons.map((lesson) => (
							<Text key={lesson.id}>{lesson.text} </Text>
						))
					) : (
						<Text>{decisionText("No cited lessons yet.")}</Text>
					)}
					{cardId && <DecisionAlternatives cardId={cardId} />}
				</div>
			}
			actions={decision.options.map((option) => ({
				id: option.id,
				label: option.label,
				intent: option.intent,
				primary: preferDelegation
					? option.intent === "delegate"
					: option.intent === "approve",
				description: `${option.consequence} ${decisionText(germanCopy("Cost:", "Kosten:"))} ${option.cost}`,
				// An answer with an effect is never picked for the person.
				acts: Boolean(option.effect),
				// Closing a task cannot be taken back, whatever the other answers do.
				...(option.effect?.kind === "cancel_work"
					? { confirm: `${option.consequence} ${option.cost}` }
					: {}),
				...(option.intent === "approve" &&
				(decision.reversibility !== "two_way" ||
					decision.protectedEffects.length > 0)
					? {
							confirm: [
								option.consequence,
								renderCardDateText(decision.blastRadius),
								// An answer with an effect does the thing itself.
								option.effect
									? ""
									: "This saves your decision; execution still follows the originating Work's permissions.",
							]
								.map((part) => part.trim().replace(/([^.!?])$/, "$1."))
								.filter(Boolean)
								.join(" "),
						}
					: {}),
			}))}
			editAction={
				decision.kind === "question" ||
				decision.options.some((option) => option.effect)
					? undefined
					: {
							id: "change",
							label: decisionText(
								germanCopy("Save changes", "Änderungen speichern"),
							),
						}
			}
			onDecision={(feedback) =>
				onDecision(
					scopeEdited
						? { ...feedback, originalBody: defaultScope, body: scope.trim() }
						: feedback,
					feedback.action === "change"
						? "change"
						: decision.options.find((option) => option.id === feedback.action)!
								.intent,
					performance.now() - shownAt.current,
				)
			}
			onNext={onNext}
			onPrevious={onPrevious}
		/>
	);
}
