import type { DecisionCardView } from "@/components/decision-card-sections";
import { DecisionFace } from "@/components/decision-face";
import { DecisionAgentDetails } from "@/components/decision-agent-details";
import { CardRevisionPanel } from "@/components/card-revision-panel";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	Collapsible,
	CollapsibleDefaultContent,
} from "@/components/kumo/collapsible";
import { Button } from "@/components/kumo/button";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";
import { InlineMarkdown } from "@/components/decision-proposal-body";
import { plainDecisionText } from "@/lib/plain-decision-text";
import { decisionText } from "@/shared/os-copy";

export function DecisionRequestBody({ view }: { view: DecisionCardView }) {
	const {
		deckNotice,
		citedSources,
		revising,
		setRevising,
		revision,
		secureConnection,
		disabled,
		pending,
		saving,
		saved,
		busy,
		painted,
		revisionsOpen,
		setRevisionsOpen,
		section,
		changeRequest,
		kind,
		asker,
		suggestedAnswers,
		answer,
		setAnswer,
		yesNoLabel,
		approve,
		reject,
		submit,
		askerInText,
		reasonsOpen,
		reasons,
		confirmation,
		setConfirmation,
		error,
		feedbackOpen,
		feedback,
		setFeedback,
		feedbackAction,
		staged,
		stale,
		setWhyTarget,
		rail,
		why,
		learnedWhy,
	} = view;
	return (
		<div className="fd-card-body grid grid-cols-1 gap-4">
			{deckNotice}
			{citedSources}
			<div
				data-card-feedback-content
				aria-busy={revising}
				className={revising ? "opacity-60" : undefined}
				onPointerDown={(event) => {
					if (
						revision &&
						!secureConnection &&
						(event.pointerType === "touch" || event.pointerType === "pen")
					)
						event.stopPropagation();
				}}
			>
				<DecisionFace view={view} />
			</div>
			{secureConnection && (
				<Button variant="outline" render={<a href="/account/connections" />}>
					Open connection settings
				</Button>
			)}
			{revision && !secureConnection && (painted || revisionsOpen) && (
				<Collapsible
					// Closed, it keeps its listeners but takes no row in the card.
					className={revisionsOpen ? undefined : "contents"}
					open={revisionsOpen}
					onOpenChange={setRevisionsOpen}
				>
					<CollapsibleDefaultContent keepMounted>
						<CardRevisionPanel
							key={revision.requestId}
							target={revision}
							contentKind={
								kind === "proposal"
									? "plan"
									: kind === "outbound"
										? "email"
										: "text"
							}
							agentName={asker}
							disabled={disabled || pending || saving || saved}
							onRevising={setRevising}
							cardRef={section}
							openRequest={changeRequest}
							onOpen={() => setRevisionsOpen(true)}
						/>
					</CollapsibleDefaultContent>
				</Collapsible>
			)}
			{kind === "question" && !secureConnection && !disabled && !saved ? (
				<div className="grid gap-3">
					{suggestedAnswers.length ? (
						<div
							className="flex flex-wrap gap-2"
							aria-label={decisionText("Suggested answers")}
						>
							{suggestedAnswers.map((suggestion) => (
								<Button
									key={suggestion}
									variant={answer === suggestion ? "default" : "outline"}
									disabled={busy}
									onClick={() => setAnswer(suggestion)}
								>
									{suggestion}
								</Button>
							))}
						</div>
					) : null}
					<Textarea
						className="fd-answer"
						data-optional={yesNoLabel ? "" : undefined}
						rows={yesNoLabel ? 1 : 3}
						aria-label={decisionText("Your answer")}
						placeholder={decisionText(
							yesNoLabel ? "Or write your own answer…" : "Your answer…",
						)}
						value={answer}
						disabled={busy}
						onChange={(event) => setAnswer(event.target.value)}
						onKeyDown={(event) => {
							if (
								event.key === "Enter" &&
								(event.metaKey || event.ctrlKey) &&
								!event.nativeEvent.isComposing &&
								approve
							) {
								event.preventDefault();
								void submit(approve);
							}
						}}
					/>
				</div>
			) : null}
			{staged && !saved ? (
				<p role="status" data-agent-staged-note>
					{decisionText("Prepared in chat:")} {staged.label}
				</p>
			) : null}
			{saved ? (
				<Text role="label" tone="secondary">
					{decisionText("Decision saved")}
				</Text>
			) : (
				<>
					{reasonsOpen && reject ? (
						<div
							className="flex flex-wrap gap-2"
							aria-label={decisionText("Why not this?")}
						>
							{reasons.map((reason) => (
								<Button
									key={reason}
									variant="outline"
									disabled={busy}
									onClick={() => void submit(reject, reason)}
								>
									{reason}
								</Button>
							))}
						</div>
					) : null}
					<ConfirmDialog
						open={Boolean(confirmation)}
						onOpenChange={(open) => {
							if (!open) setConfirmation(null);
						}}
						title={decisionText("Confirm decision")}
						description={confirmation?.confirm}
						cancelLabel={decisionText("Go back")}
						confirmLabel={decisionText("Confirm")}
						pendingLabel={decisionText("Confirming…")}
						retryLabel={decisionText("Try again")}
						isPending={saving}
						confirmDisabled={busy || confirmation?.confirmDisabled}
						error={error || undefined}
						onConfirm={() => {
							if (confirmation) void submit(confirmation, undefined, true);
						}}
					>
						{confirmation?.confirmContent}
					</ConfirmDialog>
					{feedbackOpen && !disabled && !secureConnection ? (
						<div className="fd-feedback grid gap-2">
							<Textarea
								autoFocus
								aria-label={decisionText("Optional feedback")}
								placeholder={decisionText(
									`What should ${askerInText} change? (optional)`,
								)}
								rows={2}
								value={feedback}
								onChange={(event) => setFeedback(event.target.value)}
							/>
							{feedbackAction ? (
								<Button
									className="w-fit"
									disabled={busy || !feedback.trim()}
									onClick={() => void submit(feedbackAction)}
								>
									{feedbackAction.label}
								</Button>
							) : null}
						</div>
					) : null}
				</>
			)}
			{stale && !saved ? (
				<div role="alert" className="fd-stale grid gap-2">
					<Text weight="semibold">
						{decisionText("Something changed since this was asked")}
					</Text>
					<Text>
						{decisionText(
							`${asker} added a newer note to the linked task. Read it, then save your answer against the latest version.`,
						)}
					</Text>
					{stale.note && (
						<blockquote className="fd-stale-note">
							<InlineMarkdown text={plainDecisionText(stale.note)} />
						</blockquote>
					)}
					<Button
						className="w-fit"
						disabled={busy}
						onClick={() =>
							void submit(stale.action, stale.reason, true, stale.through)
						}
					>
						{saving
							? decisionText("Saving…")
							: decisionText("Save with the latest version")}
					</Button>
				</div>
			) : null}
			{error ? (
				<p role="alert" className="text-kumo-danger">
					{error}
				</p>
			) : null}
			<DecisionAgentDetails view={view} />
			{!rail && (why || learnedWhy) && (
				<div data-why-target ref={setWhyTarget} />
			)}
		</div>
	);
}
