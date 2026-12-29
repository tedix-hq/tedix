import type { ReactNode } from "react";
import type { DecisionCardView } from "@/components/decision-card-sections";
import { FeedDeckDisclosure } from "@/components/feed-deck-primitives";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";
import {
	plainDecisionSource,
	plainDecisionText,
	plainWhyMe,
} from "@/lib/plain-decision-text";
import { relativeTime } from "@/lib/time";
import { decisionText } from "@/shared/os-copy-decisions";
import {
	DecisionProposalBody,
	InlineMarkdown,
} from "@/components/decision-proposal-body";

export function DecisionFace({ view }: { view: DecisionCardView }) {
	const {
		editing,
		editContent,
		draft,
		setDraft,
		busy,
		faceState,
		due,
		whyNow,
		face,
		faceContent,
		content,
		body,
		title,
		originalQuestion,
		outcomes,
		showReplyEffects,
		displayRecommended,
		autoAction,
		autoId,
		autoSeconds,
		actionLabel,
		setAutoStopped,
		detailsOpen,
		setDetailsOpen,
		stakes,
	} = view;
	// The original question, or several answers, cannot be judged without what
	// each answer does; a summary of one yes already says it.
	const outcomeList = outcomes.length > 0 && (
		<DecisionOutcomes>
			<dl className="fd-outcomes" aria-label={decisionText("What happens")}>
				{outcomes.map(([label, effect, actionId]) => {
					const isRecommended =
						Boolean(displayRecommended) && actionId === displayRecommended?.id;
					return (
						<div key={actionId ?? label}>
							<dt data-recommended={isRecommended || undefined}>
								{label}
								{isRecommended && <span> · {decisionText("Recommended")}</span>}
							</dt>
							<dd>
								<InlineMarkdown text={effect} />
							</dd>
						</div>
					);
				})}
			</dl>
		</DecisionOutcomes>
	);
	const outcomesOnFace = !face || view.multiOption || showReplyEffects;
	const recommendation = face &&
		!/^review scope before allowing[.!]?$/i.test(face.recommendation.trim()) &&
		!face.recommendation.startsWith("Read the task before allowing") && (
			<Text className="fd-recommendation">
				<strong>{decisionText("Recommended:")}</strong>{" "}
				<InlineMarkdown text={face.recommendation} />
			</Text>
		);
	const question = originalQuestion && (
		<Text weight="medium" data-original-question>
			{originalQuestion}
		</Text>
	);
	return (
		<>
			{editing ? (
				<div className="grid gap-3">
					{editContent}
					<Textarea
						aria-label={decisionText("Edit draft")}
						rows={8}
						value={draft}
						onChange={(event) => setDraft(event.target.value)}
						disabled={busy}
					/>
				</div>
			) : faceState ? (
				<div className="fd-face grid gap-3">
					{face?.body && (
						<Text>
							<InlineMarkdown text={face.body} />
						</Text>
					)}
					{stakes && (
						<Text className="fd-stakes">
							<InlineMarkdown text={stakes} />
						</Text>
					)}
					{!face && (
						// No summary yet: the original ask, as written, right away.
						<div className="fd-face-original grid gap-2">
							{question}
							{content ?? <DecisionProposalBody body={body || title} />}
						</div>
					)}
					{outcomesOnFace && outcomeList}
					{faceContent}
					{showReplyEffects && recommendation}
					{autoAction && autoId && (
						<p role="status" className="fd-auto-decide">
							<span>
								{decisionText("Tedix picks")} “{actionLabel(autoAction)}”{" "}
								{decisionText("in")} {autoSeconds}s
							</span>
							<Button
								variant="ghost"
								size="sm"
								onClick={() => setAutoStopped(true)}
							>
								{decisionText("Stop")}
							</Button>
						</p>
					)}
					{(face || due || faceState.lastRelatedDecision) && (
						<FeedDeckDisclosure
							inline
							title={decisionText("Context")}
							open={detailsOpen}
							onOpenChange={setDetailsOpen}
						>
							<div className="grid min-w-0 gap-3 break-words">
								{(whyNow || due) && (
									<p className="fd-card-context" data-why-now>
										{due && (
											<strong
												className="fd-due"
												data-overdue={/overdue/.test(due) || undefined}
											>
												{due.charAt(0).toUpperCase() + due.slice(1)}
											</strong>
										)}
										{due && whyNow ? " · " : null}
										{whyNow && <InlineMarkdown text={whyNow} />}
									</p>
								)}
								{face && "whyMe" in face && plainWhyMe(face.whyMe) && (
									<Text data-why-me>
										<strong>{decisionText("Why you:")}</strong>{" "}
										<InlineMarkdown text={plainWhyMe(face.whyMe)} />
									</Text>
								)}
								{!showReplyEffects && recommendation}
								{!outcomesOnFace && outcomeList}
								{faceState.lastRelatedDecision && (
									<Text>
										<strong>{decisionText("Last time:")}</strong>{" "}
										{plainDecisionText(faceState.lastRelatedDecision.body)}{" "}
										<time dateTime={faceState.lastRelatedDecision.decidedAt}>
											({relativeTime(faceState.lastRelatedDecision.decidedAt)})
										</time>
									</Text>
								)}
								{face &&
									(content ??
										(body ? (
											<DecisionProposalBody body={plainDecisionSource(body)} />
										) : null))}
							</div>
						</FeedDeckDisclosure>
					)}
				</div>
			) : (
				<div className="grid gap-3">
					{question}
					{faceContent}
					{content ?? (body ? <DecisionProposalBody body={body} /> : null)}
					{outcomeList}
				</div>
			)}
		</>
	);
}

/** What each choice does stays on the card, before the buttons that do it. */
function DecisionOutcomes({ children }: { children: ReactNode }) {
	return (
		<div className="fd-outcomes-section grid gap-1.5">
			<Text role="label">{decisionText("What each choice does")}</Text>
			{children}
		</div>
	);
}
