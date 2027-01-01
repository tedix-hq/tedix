import { AgentDecisions } from "./agent-decisions";
import { RecommendationReviews } from "./recommendation-reviews";
import { ArrowLeft, ArrowRight } from "@phosphor-icons/react";
import { recordDeckChoice } from "./deck-learning-events";
import type { DeckBandFilter } from "@/components/deck-priority-bands";
import { DecisionCardSettings } from "@/components/decision-card-settings";
import { DeckMissingDetails } from "@/components/deck-missing-details";
import { DeckCurationFooter } from "@/components/deck-curation-footer";
import { DeckCurationInbox } from "@/components/deck-curation-inbox";
import { DecisionContextRail } from "@/components/decision-context-rail";
import { DecisionContextSection } from "@/components/decision-context-section";
import { LearnedToday } from "@/components/learned-today";
import { DeckAttentionMetrics } from "@/components/deck-attention-metrics";
import {
	CardFaceContext,
	type DeckCardDraft,
} from "@/components/deck-presentation-context";
import { CardContextFeedback } from "@/components/card-context-feedback";
import { DecisionClassCalibration } from "@/components/decision-class-calibration";
import { DecisionLearningContext } from "@/components/decision-learning-context";
import { DecisionLearningFeedback } from "@/components/decision-learning-feedback";
import { ShortcutTooltip } from "@/components/feed-deck-primitives";
import {
	createElement,
	memo,
	useDeferredValue,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { useWorkspacePresence } from "@/lib/workspace-presence";
import { shouldIgnorePageShortcut } from "@/lib/keyboard";
import { type DecisionDeckConfig } from "@tedix/api-contract/schemas/os-decision-deck";
import { DecisionAttentionContext } from "@/components/decision-attention-context";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { WorkReadRegion } from "@/components/work-read-region";
import { osQuery } from "@/lib/os-query-options";
import { DeckCardAgentContext } from "@/lib/deck-card-agent";
import { decisionText } from "@/shared/os-copy-decisions";
import { DecisionDeckDetail } from "./decision-deck-detail";
import { DecisionDeckFilters } from "./decision-deck-filters";
import { DecisionDeckList } from "./decision-deck-list";
import { DecisionSaveReceipt } from "./decision-save-receipt";
import { useDecisionDeck } from "./use-decision-deck";
import { revealDecisionCard } from "@/lib/reveal-decision-card";

/** Widgets that use the arrow keys themselves, such as tabs and menus. */
const ARROW_OWNERS =
	"[role=radiogroup], [role=radio], [role=tablist], [role=tab], [role=listbox], [role=menu], [role=menubar], [role=menuitem], [role=slider], [role=grid], [role=tree], [role=dialog], [role=alertdialog]";

/** Paging controls redraw only when their direction changes, not on every card. */
const DeckPageButton = memo(function DeckPageButton({
	direction,
	onPage,
}: {
	direction: "previous" | "next";
	onPage: (direction: "previous" | "next") => void;
}) {
	return (
		<ShortcutTooltip
			label={decisionText(
				direction === "next"
					? "Next card · records nothing"
					: "Previous card · records nothing",
			)}
			shortcut={direction === "next" ? "→" : "←"}
			keyshortcuts={direction === "next" ? "ArrowRight" : "ArrowLeft"}
		>
			<Button
				variant="ghost"
				aria-label={decisionText(direction === "next" ? "Next" : "Previous")}
				onClick={() => onPage(direction)}
			>
				{direction === "next" ? (
					<ArrowRight aria-hidden="true" />
				) : (
					<ArrowLeft aria-hidden="true" />
				)}
			</Button>
		</ShortcutTooltip>
	);
});

export function DecisionDeckApp(props: {
	config: DecisionDeckConfig;
	workspaceId?: string;
	/** Read the queue at this fixed pace instead of backing off when unchanged. */
}) {
	return (
		<DecisionContextRail surface="deck">
			<WorkReadRegion>
				<DecisionDeckContent {...props} />
			</WorkReadRegion>
		</DecisionContextRail>
	);
}

function DecisionDeckContent({
	config,
	workspaceId,
}: {
	config: DecisionDeckConfig;
	workspaceId?: string;
}) {
	const deck = useDecisionDeck(config, workspaceId);
	const {
		deckRoot,
		client,
		optimisticIds,
		learningModel,
		mode,
		sessionLearningId,
		contextQuestion,
		setContextQuestion,
		setIndex,
		focusCard,
		agentSlots,
		profile,
		now,
		selected,
		focusedFactoryCard,
		filtered,
		detailsOnly,
		rank,
		selectedViewKey,
		current,
		classId,
		instrumentationClassId,
		learning,
		clearFocusCard,
		next,
		previous,
		learningCard,
		show,
		cardType,
		faceState,
		cardSettingsOpen,
		setCardSettingsOpen,
		practiceMode,
		waitingMode,
		setBand,
	} = deck;
	const [decisionAt, setDecisionAt] = useState(0);
	useEffect(() => {
		const saved = () => setDecisionAt(Date.now());
		window.addEventListener("tedix:decision-saved", saved);
		return () => window.removeEventListener("tedix:decision-saved", saved);
	}, []);
	const participants = useWorkspacePresence({
		workspaceId: workspaceId ?? null,
		location: { surface: "canvas", decisionAt },
	});
	const peerAnswer = participants.reduce(
		(latest, peer) => Math.max(latest, peer.location?.decisionAt ?? 0),
		0,
	);
	useEffect(() => {
		if (peerAnswer)
			void client.invalidateQueries({
				queryKey: osQuery.workInteractions.listInbox.key(),
			});
	}, [client, peerAnswer]);
	// The toolbar's band counts follow a decision on the next render, and its
	// handlers read this render's state, so it can skip redrawing on a decision.
	const settledIds = useDeferredValue(optimisticIds);
	const toolbarActions = useRef({ show, clearFocusCard });
	toolbarActions.current = { show, clearFocusCard };
	const [onBandChange] = useState(() => (value: DeckBandFilter) => {
		setBand(value);
		toolbarActions.current.clearFocusCard();
		setIndex(0);
	});
	const [onOpen] = useState(
		() => (cardId: string) => void toolbarActions.current.show(cardId),
	);
	const keyPaging = useRef({ next, previous, active: false });
	keyPaging.current = {
		next,
		previous,
		active: !waitingMode && Boolean(selected ?? focusedFactoryCard),
	};
	const drafts = useRef(new Map<string, DeckCardDraft>());
	const selectedCardKey = selected
		? `${mode}:${selected.id}:${selected.row?.request.version ?? 0}`
		: focusedFactoryCard && focusCard
			? `${mode}:${focusCard}`
			: null;
	const prevCardKey = useRef<string | null>(null);
	const focusInCard = useRef(false);
	useLayoutEffect(() => {
		const previousKey = prevCardKey.current;
		prevCardKey.current = selectedCardKey;
		if (!previousKey || !selectedCardKey || previousKey === selectedCardKey)
			return;
		const root = deckRoot.current;
		revealDecisionCard(root);
		if (
			focusInCard.current &&
			(!document.activeElement || document.activeElement === document.body)
		) {
			root
				?.querySelector<HTMLElement>(".fd-deck-current .fd-decision")
				?.focus({ preventScroll: true });
		}
	}, [selectedCardKey, deckRoot]);
	// Left and right arrows only move between cards: no answer, skip or
	// learning event. A card that pages itself marks the key as handled.
	useEffect(() => {
		const page = (event: KeyboardEvent) => {
			if (
				(event.key !== "ArrowRight" && event.key !== "ArrowLeft") ||
				event.metaKey ||
				event.ctrlKey ||
				event.altKey ||
				event.shiftKey ||
				!keyPaging.current.active ||
				(event.target instanceof Element &&
					event.target.closest(ARROW_OWNERS)) ||
				shouldIgnorePageShortcut(event)
			)
				return;
			event.preventDefault();
			if (event.key === "ArrowRight") keyPaging.current.next();
			else keyPaging.current.previous();
		};
		document.addEventListener("keydown", page);
		return () => document.removeEventListener("keydown", page);
	}, []);
	const [pageTo] = useState(
		() => (direction: "previous" | "next") => keyPaging.current[direction](),
	);
	const pageButton = (direction: "previous" | "next") => (
		<DeckPageButton direction={direction} onPage={pageTo} />
	);
	// Deciding pages on the position line, so the card keeps its height.
	const paging =
		mode !== "history" &&
		(selected || focusedFactoryCard) &&
		filtered.length > 1
			? {
					label: decisionText("Move between cards"),
					previous: pageButton("previous"),
					next: pageButton("next"),
				}
			: undefined;
	// Phones have no room on the position line for touch-sized buttons.
	const phonePaging = paging && (
		<nav
			className="fd-deck-navigation fd-deck-phone-paging"
			aria-label={paging.label}
			data-focus-ring="inset"
		>
			{pageButton("previous")}
			{pageButton("next")}
		</nav>
	);
	const content = createElement(
		DecisionLearningContext.Provider,
		{
			value:
				mode === "decide" && selected && learningModel.data?.config.enabled
					? rank(selected)
					: null,
		},
		<DecisionAttentionContext.Provider
			value={
				profile.data?.id
					? (choice) => {
							if (mode !== "decide" || !selected) return;
							recordDeckChoice(choice, {
								...learningCard(selected),
								viewKey: selectedViewKey!,
								userId: profile.data!.id,
								now,
								deckProjectId: config.projectId,
								presentation: faceState?.presentation,
								optionIntent: (action) =>
									current?.options.find((option) => option.id === action)
										?.intent,
								onContextQuestion: setContextQuestion,
							});
						}
					: null
			}
		>
			<div
				ref={deckRoot}
				className="feed-deck fd-deck mx-auto grid w-full min-w-0 pb-8"
				data-workspace-app-entry="decision-deck"
				onFocusCapture={(event) => {
					focusInCard.current = Boolean(
						event.target instanceof Node &&
						event.currentTarget
							.querySelector(".fd-decision-stack")
							?.contains(event.target),
					);
				}}
			>
				<DecisionLearningFeedback eventId={sessionLearningId} />
				{mode === "decide" &&
					selected &&
					contextQuestion === selectedViewKey && (
						<CardContextFeedback key={selected.id} cardId={selected.id} />
					)}
				{workspaceId && profile.data?.id && (
					<RecommendationReviews
						key={workspaceId}
						workspaceId={workspaceId}
						projectId={config.projectId}
						viewerId={profile.data.id}
					/>
				)}
				<DecisionDeckFilters
					deck={deck}
					config={config}
					settledIds={settledIds}
					onBandChange={onBandChange}
					onOpen={onOpen}
				/>
				<div
					aria-live="polite"
					className="empty:absolute"
					hidden={mode !== "decide"}
				>
					{deck.saveReceipt && (
						<DecisionSaveReceipt
							key={deck.saveReceipt.key}
							{...deck.saveReceipt.data}
						/>
					)}
				</div>
				{mode === "history" &&
					!config.projectId &&
					config.showAgentDecisions !== false && <AgentDecisions />}
				<DecisionDeckList
					deck={deck}
					config={config}
					paging={paging}
					phonePaging={phonePaging}
				>
					<DecisionDeckDetail
						deck={deck}
						config={config}
						drafts={drafts}
						selectedCardKey={selectedCardKey}
						pageButton={pageButton}
						phonePaging={phonePaging}
					/>
				</DecisionDeckList>
				<DeckMissingDetails rows={detailsOnly} />
				<DecisionCardSettings
					defaultLayout={config.cardLayout}
					open={cardSettingsOpen}
					onOpenChange={setCardSettingsOpen}
					cardType={cardType}
				/>
				<DecisionContextSection sectionId="style" title="Your decisions">
					<p>
						{learning?.ready
							? "Your recent choices favour this kind of recommendation."
							: "Your choices help shape future recommendations."}
					</p>
					{/* Stats load only when someone asks for them. */}
					<Collapsible>
						<CollapsibleDefaultTrigger>
							{decisionText("Stats and learned rules")}
						</CollapsibleDefaultTrigger>
						<CollapsibleDefaultContent className="grid gap-3">
							{!practiceMode && (
								<DeckCurationInbox
									recipientId={profile.data?.id}
									curators={learningModel.data?.config.deckCurators}
								/>
							)}
							{!practiceMode && <DeckCurationFooter />}
							<DeckAttentionMetrics />
							<LearnedToday />
							{mode === "decide" && classId && (
								<DecisionClassCalibration
									classId={instrumentationClassId ?? classId}
								/>
							)}
						</CollapsibleDefaultContent>
					</Collapsible>
				</DecisionContextSection>
			</div>
		</DecisionAttentionContext.Provider>,
	);
	return createElement(
		CardFaceContext.Provider,
		{ value: faceState },
		createElement(
			DeckCardAgentContext.Provider,
			{ value: agentSlots },
			content,
		),
	);
}
