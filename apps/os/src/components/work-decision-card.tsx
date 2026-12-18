import { WorkLayoutRegion } from "./work-layout";
import { DecisionAgentDetails } from "@/components/decision-agent-details";
import { DecisionRailContext } from "@/components/decision-context-rail";
import type {
	WorkActorReference,
	WorkContributionSource,
} from "@tedix/api-contract/schemas/os-work-actor";
import {
	CardFaceContext,
	DeckCurationContext,
	DeckDraftContext,
	DeckFooterContext,
	DeckNoticeContext,
} from "@/components/deck-presentation-context";
import { decideForMeMode } from "@tedix/api-contract/utils/decision-card-preferences";
import { DecisionLearningContext } from "@/components/decision-learning-context";
import { credentialCard } from "@tedix/api-contract/utils/card-secrets";
import type { CardRevisionTarget } from "@/components/card-revision-panel";
import { QueryClientContext } from "@tanstack/react-query";
import { DecisionAttentionContext } from "@/components/decision-attention-context";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import {
	DeckCardAgentContext,
	useAgentRegistration,
	type DeckCardAgentOutcome,
} from "@/lib/deck-card-agent";
import {
	useContext,
	useDeferredValue,
	useEffect,
	useRef,
	useState,
	type ReactNode,
} from "react";
import {
	FeedDeckCard,
	ProposerChip,
	ProposerContext,
} from "@/components/feed-deck-primitives";
import { plainAskerName, plainDecisionText } from "@/lib/plain-decision-text";
import { workDue } from "@/lib/work-detail";
import { useDecisionMotion } from "@/components/use-decision-motion";
import {
	CardContent,
	CardDescription,
	CardHeader,
	CardTitle,
} from "@/components/kumo/card";
import {
	formatCardPresentationDates,
	osTimeZone,
	useOsFormattingPreferences,
} from "@/lib/format";
import { relativeTime, absoluteTime } from "@/lib/time";
import { useMoreBelow } from "@/lib/use-more-below";
import { decisionText } from "@/shared/os-copy";
import {
	decisionCardActionLabel,
	recommendationLean,
	renderDecisionCardDates,
	renderCardDateText,
	withoutListPrefix,
} from "@tedix/api-contract/utils/decision-card-copy";
import {
	DecisionProposalHeading,
	decisionProposalTitle,
	decisionIdentifiers,
} from "@/components/decision-proposal-body";
import {
	SUBMIT_REFUSALS,
	useDecisionSubmit,
} from "@/components/use-decision-submit";
import { useDecisionGestures } from "@/components/use-decision-gestures";
import { useDecisionExposure } from "@/components/use-decision-exposure";
import {
	withoutIfYes,
	yesNoAnswerLabel,
} from "@/components/decision-card-labels";
import type { DecisionCardView } from "@/components/decision-card-sections";
import { DecisionFooter } from "@/components/decision-footer";
import { DecisionRequestBody } from "@/components/decision-request-body";

export type DecisionCardKind =
	| "outbound"
	| "proposal"
	| "question"
	| "approval"
	| "decision"
	| "adr";
export type DecisionCardSignal =
	| "approve-as-is"
	| "edited"
	| "reason"
	| "free-text"
	| "rejected"
	| "answer";
export interface DecisionCardAction {
	id: string;
	label: string;
	intent?: "approve" | "reject" | "delegate" | "later";
	primary?: boolean;
	recommended?: boolean;
	confirm?: string;
	confirmContent?: ReactNode;
	confirmDisabled?: boolean;
	disabled?: boolean;
	description?: string;
	/**
	 * Choosing this answer does something beyond saving it: it restarts,
	 * reassigns, closes, completes or takes over a task, or sends something.
	 * A card with such an answer always waits for a person.
	 */
	acts?: boolean;
}
export interface DecisionCardFeedback {
	action: string;
	signal: DecisionCardSignal;
	body: string;
	originalBody?: string;
	reason?: string;
	feedback?: string;
	/** Set on the retry after a stale-card refusal: answer against the newer note. */
	reviewedChangesThrough?: string;
}

const OUTBOUND_REJECT_REASONS = [
	"wrong tone",
	"wrong facts",
	"not now",
	"don't send",
] as const;

/** "Decide for me" may pick on its own only when the writer is at least this sure. */
const AUTO_DECIDE_CONFIDENCE = 0.8;
const AUTO_DECIDE_SECONDS = 5;

/** Shared review surface. Callers own authorization, persistence and provider effects. */
export function WorkDecisionCard({
	kind,
	title,
	pageTitle,
	askedBy,
	actor,
	askerActor,
	source,
	at,
	why,
	body = "",
	agentDetails,
	content,
	faceContent,
	citedSources,
	actions = [],
	feedbackAction,
	editAction,
	allowEdits = true,
	editContent,
	hasEdits = false,
	suggestedAnswers = [],
	initialAnswer = "",
	revisionTarget,
	connectionSettings = false,
	rejectReasons,
	pending = false,
	disabled = false,
	onDecision,
	onDecisionSettled,
	onNext,
	onPrevious,
}: {
	kind: DecisionCardKind;
	title: string;
	pageTitle?: string;
	askedBy: string;
	actor?: WorkActorReference;
	/** Displayed asker when the authenticated submitter only carries the request. */
	askerActor?: WorkActorReference;
	source?: WorkContributionSource;
	at?: string;
	why?: ReactNode;
	body?: string;
	/** The asker's full text, shown only under "Details for agents". */
	agentDetails?: string;
	content?: ReactNode;
	/** Shown on the card face, not behind Context: fields the answer needs. */
	faceContent?: ReactNode;
	citedSources?: ReactNode;
	actions?: readonly DecisionCardAction[];
	feedbackAction?: DecisionCardAction;
	editAction?: DecisionCardAction;
	allowEdits?: boolean;
	editContent?: ReactNode;
	hasEdits?: boolean;
	suggestedAnswers?: readonly string[];
	initialAnswer?: string;
	revisionTarget?: CardRevisionTarget;
	connectionSettings?: boolean;
	/** One-tap reasons a reject asks for; outbound cards always ask. */
	rejectReasons?: readonly string[];
	pending?: boolean;
	disabled?: boolean;
	autoFocus?: boolean;
	onDecision: (feedback: DecisionCardFeedback) => Promise<unknown>;
	onDecisionSettled?: () => void;
	onNext?: () => void;
	onPrevious?: () => void;
}) {
	useOsFormattingPreferences();
	const faceState = useContext(CardFaceContext);
	const face = faceState?.presentation
		? formatCardPresentationDates(
				renderDecisionCardDates(
					faceState.presentation,
					faceState.dates,
					faceState.now,
					faceState.timeZone ?? osTimeZone(),
				),
			)
		: null;
	// The headline is always real text: the short summary's ask when it exists,
	// otherwise the original request title. Never a status word or list number.
	const heading = decisionProposalTitle(
		plainDecisionText(
			withoutListPrefix(face?.title ?? renderCardDateText(title)),
		) || "Review this request?",
	);
	const asker = plainAskerName(askedBy);
	const cardType = faceState?.cardType ?? kind;
	const cardPreferences = faceState?.preferences;
	const compact = cardPreferences?.density === "compact";
	const decideMode = decideForMeMode(cardPreferences, cardType);
	// The Deck's progress line already states the due date.
	const dueAt = faceState?.dueInHeader ? undefined : faceState?.dates?.[0];
	const due = dueAt ? workDue(dueAt, faceState?.now) : "";
	const stakes = face && "stakes" in face ? face.stakes : undefined;
	const [detailsOpen, setDetailsOpen] = useState(false);
	const [stale, setStale] = useState<{
		through: string;
		note?: string;
		action: DecisionCardAction;
		reason?: string;
	} | null>(null);
	const [changeRequest, setChangeRequest] = useState(0);
	const queryClient = useContext(QueryClientContext);
	const revision = revisionTarget;
	const secureConnection =
		connectionSettings || credentialCard(`${title} ${body}`);
	const identifiers = decisionIdentifiers(
		`${title} ${body} ${agentDetails ?? ""}`,
	);
	const deckFooter = useContext(DeckFooterContext);
	const deckCuration = useContext(DeckCurationContext);
	const deckNotice = useContext(DeckNoticeContext);
	const proposer = useContext(ProposerContext);
	const askedAt = at ?? proposer.source?.capturedAt;
	const submittingActor = actor ?? proposer.actor;
	const contributionSource = source ?? proposer.source;
	const footer = useRef<HTMLDivElement>(null);
	const cardBody = useMoreBelow<HTMLDivElement>();
	useEffect(() => {
		const node = footer.current;
		if (!node) return;
		const update = () =>
			section.current?.style.setProperty(
				"--fd-footer-height",
				`${node.getBoundingClientRect().height}px`,
			);
		const observer = new ResizeObserver(update);
		observer.observe(node);
		return () => observer.disconnect();
	}, []);
	const rail = useContext(DecisionRailContext);
	const attention = useContext(DecisionAttentionContext);
	const optimistic = useContext(OptimisticDeckDecisionContext);
	const learnedWhy = useContext(DecisionLearningContext);
	const motion = useDecisionMotion();
	const section = motion.surface;
	const { shownAt, detailsOpened, onClickCapture } = useDecisionExposure({
		attention,
		section,
	});
	const deckDraft = useContext(DeckDraftContext);
	const deckDraftRef = useRef(deckDraft);
	deckDraftRef.current = deckDraft;
	const savedDraft = useRef(
		deckDraft ? deckDraft.read(deckDraft.key) : undefined,
	).current;
	const [editing, setEditing] = useState(savedDraft?.editing ?? false);
	const [whyOpen, setWhyOpen] = useState(false);
	const [whyTarget, setWhyTarget] = useState<HTMLDivElement | null>(null);
	const [draft, setDraft] = useState(savedDraft?.draft ?? body);
	const [revising, setRevising] = useState(false);
	const [revisionsOpen, setRevisionsOpen] = useState(false);
	// Closed panels (choice outcomes, the change form) and the More actions
	// menu join the card on the render after it appears.
	const painted = useDeferredValue(true, false);
	useEffect(() => {
		if (!editing) setDraft(body);
	}, [body, editing]);
	const [answer, setAnswer] = useState(savedDraft?.answer ?? initialAnswer);
	const [feedbackOpen, setFeedbackOpen] = useState(
		savedDraft?.feedbackOpen ?? false,
	);
	const [feedback, setFeedback] = useState(savedDraft?.feedback ?? "");
	const [reasonsOpen, setReasonsOpen] = useState(false);
	const [confirmationId, setConfirmationId] = useState<string | null>(null);
	const confirmation =
		actions.find((action) => action.id === confirmationId) ?? null;
	const setConfirmation = (action: DecisionCardAction | null) =>
		setConfirmationId(action?.id ?? null);
	const [saving, setSaving] = useState(false);
	const [error, setError] = useState("");
	const [saved, setSaved] = useState(false);
	useEffect(() => {
		const store = deckDraftRef.current;
		if (!store) return;
		if (
			saved ||
			(answer === initialAnswer &&
				draft === body &&
				!editing &&
				feedback === "" &&
				!feedbackOpen)
		) {
			store.write(store.key, null);
			return;
		}
		store.write(store.key, {
			answer,
			draft,
			editing,
			feedback,
			feedbackOpen,
		});
	}, [
		answer,
		body,
		draft,
		editing,
		feedback,
		feedbackOpen,
		initialAnswer,
		saved,
	]);
	const answerAction = actions.find(
		(action) => action.intent === "approve" && !action.disabled,
	);
	// Before a summary is written, the asker's own closed question still gets Yes/No.
	const askFace =
		face ?? (faceState && heading.endsWith("?") ? { title: heading } : null);
	const yesNoLabel =
		kind === "question" &&
		askFace &&
		answerAction &&
		!suggestedAnswers.length &&
		!initialAnswer.trim()
			? yesNoAnswerLabel(askFace, answerAction)
			: null;
	// A yes/no question still takes a typed answer; typing one replaces "Yes".
	const yesNo = Boolean(yesNoLabel) && !answer.trim();
	// With a face the row names outcomes: do it, Change…, Not now, Decide for
	// me. Several real alternatives stay as they are; each one is an outcome.
	const outcomeRow =
		!!faceState &&
		actions.filter(
			(action) =>
				!["reject", "later", "delegate"].includes(action.intent ?? ""),
		).length <= 1;
	const delegateAction = actions.find(
		(action) => action.intent === "delegate" && !action.disabled,
	);
	const recommendedIntent =
		face && "recommendedIntent" in face ? face.recommendedIntent : undefined;
	const recommended = recommendedIntent
		? actions.find(
				(action) => action.intent === recommendedIntent && !action.disabled,
			)
		: undefined;
	const decideAction = delegateAction ?? recommended;
	const sourceRecommendations = actions.filter((action) => action.recommended);
	const displayRecommended =
		sourceRecommendations.length === 1 ? sourceRecommendations[0] : recommended;
	const suggested = decideMode === "suggest" ? recommended : undefined;
	// A decline keeps its outcome name; the old "No / Not needed" reads as "Decline".
	const actionLabel = (action: DecisionCardAction) =>
		decisionCardActionLabel(
			face,
			action.id,
			action.intent,
			action.intent === "reject" && action.label === "No / Not needed"
				? decisionText("Decline")
				: action.intent === "later" && outcomeRow
					? decisionText("Not now")
					: action.intent === "delegate" && outcomeRow
						? decisionText("Decide for me")
						: action.label,
		);
	// On phones the Deck row keeps the primary and the secondary; these move to "⋯".
	// In an outcome row a decline always lives in "⋯"; swipe left and N still decline.
	// In an outcome row a decline stays in view; on phones it moves to "⋯".
	const overflowActions = outcomeRow
		? actions.filter(
				(action) => action.intent === "reject" && action !== suggested,
			)
		: actions.filter(
				(action) =>
					action.intent === "later" ||
					(action.intent === "delegate" && !action.disabled && !rail),
			);
	const [autoStopped, setAutoStopped] = useState(false);
	// "Auto when confident" only ever saves an answer. A card where any answer
	// acts on a task is never picked for the person, whatever the summary says.
	const autoAction =
		decideMode === "auto" &&
		!autoStopped &&
		recommended &&
		!recommended.confirm &&
		!actions.some((action) => action.acts) &&
		kind !== "outbound" &&
		(faceState?.confidence ?? 0) >= AUTO_DECIDE_CONFIDENCE
			? recommended
			: undefined;
	const [autoSeconds, setAutoSeconds] = useState(AUTO_DECIDE_SECONDS);
	// A loading summary never blocks the decision: the headline and original
	// request are real now, so actions stay live until a choice is submitted.
	const busy = pending || saving || disabled || saved || revising;
	const approve =
		editing && editAction
			? editAction
			: actions.find(
					(action) => action.intent === "approve" && !action.disabled,
				);
	const reject = actions.find((action) => action.intent === "reject");
	// The filled button is the answer the recommendation gives. "Wait — …"
	// fills none, so Yes never sits highlighted beside advice not to say yes.
	const lean =
		recommendedIntent ??
		recommendationLean(
			face && "recommendation" in face ? face.recommendation : null,
		);
	const primaryOption =
		approve ??
		displayRecommended ??
		actions.find((action) => action.primary && !action.disabled);
	const highlighted =
		suggested ??
		(lean === "reject" ? reject : lean === "later" ? undefined : primaryOption);
	const multiOption =
		!outcomeRow &&
		actions.filter(
			(action) =>
				!["reject", "later", "delegate"].includes(action.intent ?? ""),
		).length > 1;
	const reasons = rejectReasons?.length
		? rejectReasons
		: kind === "outbound"
			? OUTBOUND_REJECT_REASONS
			: [];
	const { submit, choose } = useDecisionSubmit({
		kind,
		body,
		draft,
		answer,
		feedback,
		hasEdits,
		initialAnswer,
		yesNo,
		askFace,
		secureConnection,
		busy,
		staleThrough: stale?.through,
		reasons,
		editAction,
		feedbackAction,
		section,
		motion,
		shownAt,
		detailsOpened,
		revision,
		attention,
		optimistic,
		queryClient,
		deckDraftRef,
		onDecision,
		onNext,
		onDecisionSettled,
		setStale,
		setConfirmation,
		setError,
		setSaving,
		setSaved,
		setEditing,
		setReasonsOpen,
	});
	const gestures = useDecisionGestures({
		section,
		motion,
		busy,
		confirmation,
		why,
		rail,
		allowEdits,
		editAction,
		setEditing,
		setWhyOpen,
		decideAction,
		actions,
		onNext,
		onPrevious,
		approve,
		reject,
		choose,
	});
	// "Auto when confident": a visible countdown the person can stop, never a silent pick.
	const autoId = autoAction && !busy && !editing ? autoAction.id : null;
	useEffect(() => {
		if (!autoId) return;
		setAutoSeconds(AUTO_DECIDE_SECONDS);
		const timer = setInterval(
			() => setAutoSeconds((seconds) => Math.max(0, seconds - 1)),
			1000,
		);
		return () => clearInterval(timer);
	}, [autoId]);
	const chooseRef = useRef(choose);
	chooseRef.current = choose;
	useEffect(() => {
		if (autoId && autoSeconds === 0) {
			setAutoStopped(true);
			chooseRef.current(actions.find((action) => action.id === autoId));
		}
		// Fires once when the countdown reaches zero.
	}, [autoSeconds]);
	const [stagedOptionId, setStagedOptionId] = useState<string | null>(null);
	const staged = actions.find((action) => action.id === stagedOptionId);
	const agentField =
		kind === "question"
			? "answer"
			: allowEdits && editAction && !secureConnection
				? "draft"
				: null;
	const agentAction = (id: string) =>
		actions.find((action) => action.id === id) ??
		(editAction?.id === id ? editAction : undefined);
	const unknownOption = (id: string): DeckCardAgentOutcome => ({
		ok: false,
		error: `Unknown option "${id}". Options: ${actions.map((action) => action.id).join(", ")}.`,
	});
	const agentSlots = useContext(DeckCardAgentContext);
	useAgentRegistration(agentSlots?.card, {
		kind,
		field: agentField,
		value:
			agentField === "answer" ? answer : agentField === "draft" ? draft : "",
		suggestedAnswers,
		actions: [...actions, ...(editing && editAction ? [editAction] : [])].map(
			(action) => ({
				id: action.id,
				label: action.label,
				...(action.intent ? { intent: action.intent } : {}),
				needsConfirmation: Boolean(action.confirm),
				disabled: Boolean(action.disabled),
			}),
		),
		stagedOptionId,
		busy,
		fill(text) {
			if (busy) return { ok: false, error: "The card is saving or closed." };
			if (agentField === "answer") {
				// A typed answer replaces the yes/no "Yes: <title>" body.
				setAnswer(text);
			} else if (agentField === "draft") {
				setEditing(true);
				setDraft(text);
			} else
				return {
					ok: false,
					error: "This card has no answer or draft to fill.",
				};
			return { ok: true, status: "filled" };
		},
		stage(id) {
			const action = agentAction(id);
			if (!action) return unknownOption(id);
			if (action.disabled || busy)
				return { ok: false, error: `"${action.label}" is unavailable now.` };
			setStagedOptionId(action.id);
			return { ok: true, status: "staged" };
		},
		unstage() {
			setStagedOptionId(null);
		},
		async submit(id) {
			const action = agentAction(id);
			if (!action) return unknownOption(id);
			setStagedOptionId(null);
			const status = await submit(action);
			return status === "saved" || status === "confirming"
				? { ok: true, status }
				: {
						ok: false,
						error: SUBMIT_REFUSALS[status],
					};
		},
	});
	const buttonLabel = (action: DecisionCardAction) =>
		yesNoLabel && action === answerAction && answer.trim()
			? decisionText("Send answer")
			: yesNo && yesNoLabel && action === answerAction
				? yesNoLabel
				: actionLabel(action);
	const whyNow =
		face && "context" in face && (face.story || face.context)
			? plainDecisionText(face.story ?? face.context ?? "")
			: "";
	// "Your tedi" reads "your tedi" inside a sentence.
	const askerInText = /^Your\b/.test(asker) ? `y${asker.slice(1)}` : asker;
	const effectOf = (action: DecisionCardAction) =>
		action.description
			? plainDecisionText(action.description)
			: action.intent === "approve" &&
				  kind === "question" &&
				  (!face || answer.trim())
				? decisionText(`Sends your answer to ${askerInText}.`)
				: action.intent === "approve" && face
					? plainDecisionText(withoutIfYes(face.body))
					: undefined;
	const outcomes: [string, string, string?][] =
		(face ||
			actions.some((action) => action.description) ||
			(!faceState && kind === "question")) &&
		!compact &&
		!saved
			? actions.flatMap((action): [string, string, string][] => {
					const effect =
						!action.disabled && action.intent !== "delegate"
							? effectOf(action)
							: undefined;
					return effect && effect !== buttonLabel(action)
						? [[buttonLabel(action), effect, action.id]]
						: [];
				})
			: [];
	const view: DecisionCardView = {
		kind,
		title,
		body,
		agentDetails,
		askedBy,
		asker,
		askerInText,
		actions,
		editAction,
		feedbackAction,
		allowEdits,
		hasEdits,
		suggestedAnswers,
		citedSources,
		content,
		faceContent,
		editContent,
		why,
		deckNotice,
		deckFooter,
		deckCuration,
		rail,
		learnedWhy,
		faceState,
		face,
		revision,
		secureConnection,
		disabled,
		pending,
		busy,
		saving,
		saved,
		painted,
		section,
		footer,
		submittingActor,
		contributionSource,
		identifiers,
		stale,
		draft,
		setDraft,
		editing,
		setEditing,
		revising,
		setRevising,
		revisionsOpen,
		setRevisionsOpen,
		changeRequest,
		setChangeRequest,
		whyNow,
		due,
		stakes,
		outcomes,
		displayRecommended,
		autoAction,
		autoId,
		autoSeconds,
		setAutoStopped,
		detailsOpen,
		setDetailsOpen,
		actionLabel,
		buttonLabel,
		yesNoLabel,
		yesNo,
		answer,
		setAnswer,
		approve,
		reject,
		submit,
		choose,
		reasonsOpen,
		setReasonsOpen,
		reasons,
		confirmation,
		setConfirmation,
		error,
		feedbackOpen,
		setFeedbackOpen,
		feedback,
		setFeedback,
		staged,
		whyOpen,
		setWhyOpen,
		whyTarget,
		setWhyTarget,
		outcomeRow,
		multiOption,
		overflowActions,
		suggested,
		highlighted,
		stagedOptionId,
		delegateAction,
		recommended,
	};
	return (
		<section
			ref={section}
			aria-label={heading}
			tabIndex={0}
			className="fd-decision min-w-0 rounded-xl"
			style={motion.style}
			data-dragging={motion.dragging}
			data-direction={motion.direction}
			data-exiting={motion.exiting}
			onClickCapture={onClickCapture}
			{...gestures}
		>
			<FeedDeckCard>
				<WorkLayoutRegion
					region="card"
					slots={{
						heading: (
							<>
								<CardHeader>
									<CardDescription className="flex flex-wrap items-center gap-2">
										<div className="fd-card-meta flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-0.5">
											<ProposerChip name={asker} actor={askerActor ?? actor} />
											{askedAt ? (
												<time
													className="whitespace-nowrap"
													dateTime={askedAt}
													title={absoluteTime(askedAt)}
												>
													{relativeTime(askedAt)}
												</time>
											) : null}
										</div>
									</CardDescription>
									{heading !== pageTitle && (
										<CardTitle className="text-xl leading-snug">
											<DecisionProposalHeading title={heading} />
										</CardTitle>
									)}
								</CardHeader>
							</>
						),
						request: (
							<>
								<CardContent ref={cardBody}>
									<DecisionRequestBody view={view} />
								</CardContent>
							</>
						),
						actions: <DecisionFooter view={view} />,
					}}
				/>
				{/* Technical context: one disclosure, always last on the card. */}
				<CardContent className="fd-card-details empty:hidden">
					<DecisionAgentDetails view={view} />
				</CardContent>
			</FeedDeckCard>
		</section>
	);
}
