import {
	Fragment,
	useState,
	type ContextType,
	type CSSProperties,
	type Dispatch,
	type ReactNode,
	type RefObject,
	type SetStateAction,
} from "react";
import { createPortal } from "react-dom";
import type { formatCardPresentationDates } from "@/lib/format";
import type {
	WorkActorReference,
	WorkContributionSource,
} from "@tedix/api-contract/schemas/os-work-actor";
import type { CardRevisionTarget } from "@/components/card-revision-panel";
import { CardRevisionPanel } from "@/components/card-revision-panel";
import { ConfirmDialog } from "@/components/confirm-dialog";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import {
	DecisionContextSection,
	type DecisionRailContext,
} from "@/components/decision-context-rail";
import type { DecisionLearningContext } from "@/components/decision-learning-context";
import { DecisionLearningWhy } from "@/components/decision-learning-context";
import type { CardFaceContext } from "@/components/deck-presentation-context";
import {
	FeedDeckDisclosure,
	ShortcutTooltip,
} from "@/components/feed-deck-primitives";
import { WorkSourceProvenance } from "@/components/work-source-provenance";
import {
	plainDecisionSource,
	plainDecisionText,
	plainWhyMe,
} from "@/lib/plain-decision-text";
import { Button } from "@/components/kumo/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuTrigger,
} from "@/components/kumo/dropdown-menu";
import { DotsThree } from "@phosphor-icons/react";
import { CardFooter } from "@/components/kumo/card";
import { Textarea } from "@/components/kumo/textarea";
import { Text } from "@/components/kumo/text";
import { relativeTime } from "@/lib/time";
import { OS_COPY, decisionText } from "@/shared/os-copy";
import {
	DecisionProposalBody,
	InlineMarkdown,
} from "@/components/decision-proposal-body";
import type {
	DecisionCardAction,
	DecisionCardKind,
} from "@/components/work-decision-card";
import type {
	StaleDecision,
	SubmitStatus,
} from "@/components/use-decision-submit";

/** The card's keydown handler below owns these keys; the tooltips only show them. */
const ACTION_SHORTCUTS: Record<string, { key: string; aria: string }> = {
	approve: { key: "Y", aria: "Y" },
	reject: { key: "N", aria: "N" },
	later: { key: "L", aria: "L" },
	delegate: { key: "D", aria: "D" },
};

/*
 * The Button adapter resolves Kumo's primary label color through an inline
 * `--color-white`, which no stylesheet rule can outrank. A disabled secondary
 * action trades the accent pairing for the muted pairing feed-deck.css paints;
 * a disabled primary keeps its label color on a lighter primary fill.
 */
const DISABLED_ACTION_LABEL = {
	"--color-white": "var(--muted-foreground)",
} as CSSProperties;

/** Row controls the phone overflow menu presses on the person's behalf. */
const QUIET_CONTROLS = {
	later: "[data-deck-later]",
	notUseful: "[data-deck-not-useful] > button",
	why: ".fd-card-why button",
	steward: "[data-deck-steward]",
} as const;

export interface DecisionCardView {
	kind: DecisionCardKind;
	title: string;
	body: string;
	agentDetails?: string;
	askedBy: string;
	asker: string;
	askerInText: string;
	actions: readonly DecisionCardAction[];
	editAction?: DecisionCardAction;
	feedbackAction?: DecisionCardAction;
	allowEdits: boolean;
	hasEdits: boolean;
	suggestedAnswers: readonly string[];
	citedSources: ReactNode;
	content: ReactNode;
	faceContent: ReactNode;
	editContent: ReactNode;
	why: ReactNode;
	deckNotice: ReactNode;
	deckFooter: ReactNode;
	deckCuration: ReactNode;
	rail: ContextType<typeof DecisionRailContext>;
	learnedWhy: ContextType<typeof DecisionLearningContext>;
	faceState: ContextType<typeof CardFaceContext>;
	face: ReturnType<typeof formatCardPresentationDates> | null;
	revision?: CardRevisionTarget;
	secureConnection: boolean;
	disabled: boolean;
	pending: boolean;
	busy: boolean;
	saving: boolean;
	saved: boolean;
	painted: boolean;
	section: RefObject<HTMLElement | null>;
	footer: RefObject<HTMLDivElement | null>;
	submittingActor?: WorkActorReference;
	contributionSource?: WorkContributionSource;
	identifiers: readonly string[];
	stale: StaleDecision | null;
	draft: string;
	setDraft: Dispatch<SetStateAction<string>>;
	editing: boolean;
	setEditing: Dispatch<SetStateAction<boolean>>;
	revising: boolean;
	setRevising: Dispatch<SetStateAction<boolean>>;
	revisionsOpen: boolean;
	setRevisionsOpen: Dispatch<SetStateAction<boolean>>;
	changeRequest: number;
	setChangeRequest: Dispatch<SetStateAction<number>>;
	whyNow: string;
	due: string;
	stakes?: string;
	outcomes: [string, string, string?][];
	displayRecommended?: DecisionCardAction;
	autoAction?: DecisionCardAction;
	autoId: string | null;
	autoSeconds: number;
	setAutoStopped: Dispatch<SetStateAction<boolean>>;
	detailsOpen: boolean;
	setDetailsOpen: Dispatch<SetStateAction<boolean>>;
	actionLabel: (action: DecisionCardAction) => string;
	buttonLabel: (action: DecisionCardAction) => string;
	yesNoLabel: string | null;
	yesNo: boolean;
	answer: string;
	setAnswer: Dispatch<SetStateAction<string>>;
	approve?: DecisionCardAction;
	reject?: DecisionCardAction;
	submit: (
		action: DecisionCardAction,
		reason?: string,
		confirmed?: boolean,
		reviewedThrough?: string,
	) => Promise<SubmitStatus>;
	choose: (action: DecisionCardAction | undefined) => void;
	reasonsOpen: boolean;
	setReasonsOpen: Dispatch<SetStateAction<boolean>>;
	reasons: readonly string[];
	confirmation: DecisionCardAction | null;
	setConfirmation: (action: DecisionCardAction | null) => void;
	error: string;
	feedbackOpen: boolean;
	setFeedbackOpen: Dispatch<SetStateAction<boolean>>;
	feedback: string;
	setFeedback: Dispatch<SetStateAction<string>>;
	staged?: DecisionCardAction;
	whyOpen: boolean;
	setWhyOpen: Dispatch<SetStateAction<boolean>>;
	whyTarget: HTMLDivElement | null;
	setWhyTarget: Dispatch<SetStateAction<HTMLDivElement | null>>;
	outcomeRow: boolean;
	multiOption: boolean;
	overflowActions: readonly DecisionCardAction[];
	suggested?: DecisionCardAction;
	highlighted?: DecisionCardAction;
	stagedOptionId: string | null;
	delegateAction?: DecisionCardAction;
	recommended?: DecisionCardAction;
}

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
		outcomes,
		displayRecommended,
		autoAction,
		autoId,
		autoSeconds,
		actionLabel,
		buttonLabel,
		setAutoStopped,
		detailsOpen,
		setDetailsOpen,
		stakes,
		actions,
	} = view;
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
					{face &&
						!/^review scope before allowing[.!]?$/i.test(
							face.recommendation.trim(),
						) &&
						!face.recommendation.startsWith(
							"Read the task before allowing",
						) && (
							<Text className="fd-recommendation">
								<strong>{decisionText("Recommended:")}</strong>{" "}
								<InlineMarkdown text={face.recommendation} />
							</Text>
						)}
					{faceContent}
					{!face && (
						// No summary yet: the original ask, as written, right away.
						<div className="fd-face-original grid gap-2">
							{content ?? <DecisionProposalBody body={body || title} />}
						</div>
					)}
					{outcomes.length > 0 && (
						<FeedDeckDisclosure
							inline
							title={decisionText("What each choice does")}
						>
							<dl
								className="fd-outcomes"
								aria-label={decisionText("What happens")}
							>
								{outcomes.map(([label, effect, actionId]) => (
									<div key={actionId ?? label}>
										<dt
											data-recommended={
												(displayRecommended &&
													actionId === displayRecommended.id) ||
												undefined
											}
										>
											{label}
											{displayRecommended &&
												actionId === displayRecommended.id && (
													<span> · {decisionText("Recommended")}</span>
												)}
										</dt>
										<dd>
											<InlineMarkdown text={effect} />
										</dd>
									</div>
								))}
							</dl>
						</FeedDeckDisclosure>
					)}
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
					<FeedDeckDisclosure
						inline
						title={decisionText("Context")}
						open={detailsOpen}
						onOpenChange={setDetailsOpen}
					>
						<div className="grid min-w-0 gap-3 break-words">
							{stakes && (
								<Text className="fd-stakes">
									<InlineMarkdown text={stakes} />
								</Text>
							)}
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
										<DecisionProposalBody
											body={plainDecisionSource(body)}
											inline
										/>
									) : null))}
						</div>
					</FeedDeckDisclosure>
				</div>
			) : (
				<>
					{faceContent}
					{content ?? (body ? <DecisionProposalBody body={body} /> : null)}
					{actions.some((action) => action.description) && (
						<FeedDeckDisclosure
							inline
							title={decisionText("What each choice does")}
						>
							<dl className="fd-outcomes">
								{actions.map((action) =>
									action.description ? (
										<div key={action.id}>
											<dt>{buttonLabel(action)}</dt>
											<dd>{plainDecisionText(action.description)}</dd>
										</div>
									) : null,
								)}
							</dl>
						</FeedDeckDisclosure>
					)}
				</>
			)}
		</>
	);
}

export function DecisionAgentDetails({ view }: { view: DecisionCardView }) {
	const {
		saved,
		submittingActor,
		identifiers,
		body,
		agentDetails,
		title,
		askedBy,
		contributionSource,
		rail,
	} = view;
	return (
		<>
			{!saved &&
			(submittingActor || identifiers.length > 0 || body || agentDetails) ? (
				<FeedDeckDisclosure
					inline
					className="fd-agent-details"
					title={decisionText("Details for agents")}
					onOpenChange={(open) => {
						if (open) rail?.openSection("details");
					}}
				>
					<div className="grid min-w-0 gap-3 [overflow-wrap:anywhere]">
						{submittingActor && (
							<WorkSourceProvenance
								actor={submittingActor}
								name={askedBy}
								source={contributionSource}
								details
							/>
						)}
						{identifiers.length > 0 && (
							<div className="fd-identifiers">
								{identifiers.map((id) => (
									<code key={id} className="fd-identifier" title={id}>
										{id}
									</code>
								))}
							</div>
						)}
						{(body || agentDetails) && (
							<Text className="whitespace-pre-wrap break-all font-mono text-xs">
								{[title, body, agentDetails]
									.filter(
										(part, index, parts): part is string =>
											Boolean(part) && parts.indexOf(part) === index,
									)
									.join("\n\n")}
							</Text>
						)}
					</div>
				</FeedDeckDisclosure>
			) : null}
		</>
	);
}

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
			{!rail && (why || learnedWhy) && <div ref={setWhyTarget} />}
		</div>
	);
}

export function DecisionFooter({ view }: { view: DecisionCardView }) {
	const {
		footer,
		saved,
		secureConnection,
		outcomeRow,
		multiOption,
		faceState,
		kind,
		actions,
		editing,
		editAction,
		buttonLabel,
		busy,
		yesNo,
		answer,
		draft,
		stagedOptionId,
		overflowActions,
		suggested,
		highlighted,
		stale,
		approve,
		saving,
		choose,
		rail,
		delegateAction,
		recommended,
		allowEdits,
		disabled,
		setEditing,
		setRevisionsOpen,
		setChangeRequest,
		setFeedbackOpen,
		feedbackAction,
		revision,
		body,
		hasEdits,
		submit,
		deckFooter,
		deckCuration,
		why,
		learnedWhy,
		whyOpen,
		setWhyOpen,
		whyTarget,
		painted,
		revisionsOpen,
		feedbackOpen,
		actionLabel,
	} = view;
	const [quiet, setQuiet] = useState({
		later: false,
		notUseful: false,
		why: false,
		steward: false,
	});
	const quietControl = (name: keyof typeof QUIET_CONTROLS) =>
		footer.current?.querySelector<HTMLElement>(QUIET_CONTROLS[name]) ?? null;
	return (
		<>
			{!saved && !secureConnection && (
				<CardFooter ref={footer}>
					{" "}
					<div
						data-decision-actions
						data-outcome-row={outcomeRow || undefined}
						data-multi-option={multiOption || undefined}
						className={
							faceState &&
							(kind === "decision" ||
								kind === "adr" ||
								actions.some((action) => action.description))
								? "grid grid-cols-1 gap-3 sm:grid-cols-2"
								: "flex flex-wrap gap-2"
						}
					>
						{actions
							.filter(
								(action) =>
									!(action.intent === "delegate" && action.disabled) &&
									(!editing || !editAction || action.intent === "reject"),
							)
							.map((action) => {
								const label = buttonLabel(action);
								const shortcut = ACTION_SHORTCUTS[action.intent ?? ""];
								const inactive =
									busy ||
									action.disabled ||
									(kind === "question" &&
										!yesNo &&
										action.intent !== "reject" &&
										!answer.trim()) ||
									(editing && !draft.trim());
								const control = (
									<Button
										data-decision-intent={action.intent}
										data-decision-option={
											action.intent !== "later" && action.intent !== "delegate"
												? true
												: undefined
										}
										data-agent-staged={
											action.id === stagedOptionId ? "" : undefined
										}
										data-deck-overflow={
											!outcomeRow && overflowActions.includes(action)
												? true
												: undefined
										}
										data-phone-overflow={
											outcomeRow && overflowActions.includes(action)
												? true
												: undefined
										}
										style={
											inactive && action !== approve
												? DISABLED_ACTION_LABEL
												: undefined
										}
										className={
											faceState &&
											(kind === "decision" ||
												kind === "adr" ||
												action.description)
												? "h-auto min-h-11 w-full min-w-0 justify-start whitespace-normal text-left"
												: "min-h-11 grow sm:grow-0"
										}
										data-suggested={action === suggested || undefined}
										data-highlighted={
											(action === highlighted && !stale) || undefined
										}
										variant={
											(action === highlighted && !stale) ||
											action.id === stagedOptionId
												? "default"
												: action.intent === "later" ||
													  action.intent === "delegate"
													? "ghost"
													: "outline"
										}
										disabled={inactive}
										onClick={() => choose(action)}
									>
										{saving ? (
											decisionText("Saving…")
										) : (
											<span className="grid min-w-0 gap-1 whitespace-normal break-words">
												<span>{label}</span>
											</span>
										)}
									</Button>
								);
								const button = shortcut ? (
									<ShortcutTooltip
										key={action.id}
										label={label}
										shortcut={shortcut.key}
										keyshortcuts={shortcut.aria}
									>
										{control}
									</ShortcutTooltip>
								) : (
									<Fragment key={action.id}>{control}</Fragment>
								);
								return action.intent === "delegate" && rail ? (
									<DecisionContextSection
										key={action.id}
										title="Delegate this choice"
									>
										{button}
									</DecisionContextSection>
								) : (
									button
								);
							})}
						{editing && editAction ? (
							<Button
								disabled={
									busy ||
									editAction.disabled ||
									!draft.trim() ||
									(draft === body && !hasEdits)
								}
								onClick={() => void submit(editAction)}
							>
								{editAction.label}
							</Button>
						) : null}
						{allowEdits && (kind === "outbound" || editAction) && !disabled ? (
							// Change stays on the action row, never in the rail.
							<ShortcutTooltip
								label={decisionText("Change…")}
								shortcut="E"
								keyshortcuts="E"
							>
								<Button
									variant="outline"
									className="min-h-11"
									data-card-change
									disabled={busy}
									onClick={() => setEditing(!editing)}
								>
									{editing
										? decisionText("Preview")
										: outcomeRow
											? decisionText("Change…")
											: decisionText("Change")}
								</Button>
							</ShortcutTooltip>
						) : outcomeRow &&
						  !disabled &&
						  ((revision && !secureConnection) || feedbackAction) ? (
							// No editable draft: Change… asks for changes in a note.
							<Button
								variant="outline"
								className="min-h-11"
								data-card-change
								disabled={busy}
								onClick={() => {
									if (revision && !secureConnection) {
										setRevisionsOpen(true);
										setChangeRequest((value) => value + 1);
									} else setFeedbackOpen(true);
								}}
							>
								{decisionText("Change…")}
							</Button>
						) : null}
						{outcomeRow && !delegateAction && recommended ? (
							<ShortcutTooltip
								label={decisionText("Decide for me")}
								shortcut="D"
								keyshortcuts="D"
							>
								<Button
									variant="ghost"
									className="min-h-11"
									data-decide-for-me
									disabled={busy}
									onClick={() => choose(recommended)}
								>
									{decisionText("Decide for me")}
								</Button>
							</ShortcutTooltip>
						) : null}
						{!actions.some((action) => action.intent === "later") && deckFooter}
						{deckCuration}
						<div className="fd-card-why">
							{why || learnedWhy ? (
								rail ? (
									<DecisionContextSection
										sectionId="why"
										title={decisionText("Why am I seeing this")}
										trigger
										defaultOpen
									>
										{why}
										{learnedWhy && (
											<DecisionLearningWhy explanation={learnedWhy} />
										)}
									</DecisionContextSection>
								) : (
									<Collapsible
										className="fd-why"
										open={whyOpen}
										onOpenChange={setWhyOpen}
									>
										<CollapsibleDefaultTrigger>
											{decisionText("Why am I seeing this?")}
										</CollapsibleDefaultTrigger>
										{whyTarget &&
											createPortal(
												<CollapsibleDefaultContent
													className="text-kumo-subtle"
													keepMounted
												>
													{why}
													{learnedWhy && (
														<DecisionLearningWhy explanation={learnedWhy} />
													)}
												</CollapsibleDefaultContent>,
												whyTarget,
											)}
									</Collapsible>
								)
							) : null}
						</div>
						{(overflowActions.length > 0 ||
							(!disabled && !secureConnection) ||
							deckFooter ||
							deckCuration ||
							why ||
							learnedWhy ||
							faceState?.onOpenSettings) &&
							// The menu attaches on the render after the card appears;
							// until then the same button shows in its place.
							(!painted ? (
								<Button
									variant="ghost"
									size="icon"
									className="fd-action-more !min-w-11"
									aria-label={decisionText("More actions")}
									disabled={busy}
								>
									<DotsThree aria-hidden weight="bold" size={20} />
								</Button>
							) : (
								<DropdownMenu
									onOpenChange={(open) => {
										if (open)
											setQuiet({
												later: Boolean(quietControl("later")),
												notUseful: Boolean(quietControl("notUseful")),
												why: Boolean(quietControl("why")),
												steward: Boolean(quietControl("steward")),
											});
									}}
								>
									<DropdownMenuTrigger
										render={
											<Button
												variant="ghost"
												size="icon"
												className="fd-action-more !min-w-11"
												aria-label={decisionText("More actions")}
												disabled={busy}
											/>
										}
									>
										<DotsThree aria-hidden weight="bold" size={20} />
									</DropdownMenuTrigger>
									<DropdownMenuContent align="end">
										{overflowActions.map((action) => (
											<DropdownMenuItem
												key={action.id}
												disabled={action.disabled}
												onClick={() => choose(action)}
											>
												{actionLabel(action)}
											</DropdownMenuItem>
										))}
										{revision && !secureConnection && (
											<DropdownMenuItem
												onClick={() => setRevisionsOpen((open) => !open)}
											>
												{decisionText(
													revisionsOpen
														? "Hide versions"
														: "Versions and changes",
												)}
											</DropdownMenuItem>
										)}
										{!disabled && !secureConnection && !feedbackOpen && (
											<DropdownMenuItem onClick={() => setFeedbackOpen(true)}>
												{decisionText("Give feedback")}
											</DropdownMenuItem>
										)}
										{quiet.steward && (
											<DropdownMenuItem
												onClick={() => quietControl("steward")?.click()}
											>
												{decisionText("Let the CTO tedi decide")}
											</DropdownMenuItem>
										)}
										{quiet.later && !outcomeRow && (
											<DropdownMenuItem
												onClick={() => quietControl("later")?.click()}
											>
												{decisionText("Later")}
											</DropdownMenuItem>
										)}
										{quiet.notUseful &&
											!overflowActions.some(
												(action) =>
													actionLabel(action) ===
													OS_COPY.decisionDeck.notUseful.button,
											) && (
												<DropdownMenuItem
													onClick={() => quietControl("notUseful")?.click()}
												>
													{OS_COPY.decisionDeck.notUseful.button}
												</DropdownMenuItem>
											)}
										{quiet.why && (
											<DropdownMenuItem
												onClick={() => quietControl("why")?.click()}
											>
												{decisionText("Why am I seeing this")}
											</DropdownMenuItem>
										)}
										{faceState?.onOpenSettings && (
											<DropdownMenuItem onClick={faceState.onOpenSettings}>
												{decisionText("Card settings")}
											</DropdownMenuItem>
										)}
									</DropdownMenuContent>
								</DropdownMenu>
							))}
					</div>
				</CardFooter>
			)}
		</>
	);
}
