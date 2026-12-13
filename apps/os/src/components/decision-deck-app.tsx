import { laneRequestHarness } from "@tedix/api-contract/utils/lane-runner-asker";
import { ArrowLeft, ArrowRight } from "@phosphor-icons/react";
import { DecisionOutputSources } from "./cited-output";
import { recordDeckChoice } from "./deck-learning-events";
import { decisionOutcome } from "@/lib/decision-outcome";
import { respondConfirmed } from "@/lib/respond-confirmed";
import { DecisionDeckToolbar } from "./decision-deck-toolbar";
import { DeckWaitingList } from "./decision-deck-waiting";
import { DeckReminders } from "./decision-deck-reminders";
import { ALL_CARD_SOURCES, cardSourceOptions } from "@/lib/card-source-filter";
import { CardSnooze } from "@/components/card-snooze";
import { DeckStewardHandoff } from "@/components/deck-steward-handoff";
import type { DeckBandFilter } from "@/components/deck-priority-bands";
import { DeckAskStrip } from "@/components/deck-ask-strip";
import { DeckCurationFooter } from "@/components/deck-curation-footer";
import { DeckCurationInbox } from "@/components/deck-curation-inbox";
import { DeckNotUseful } from "@/components/deck-not-useful";
import { DecisionCardSettings } from "@/components/decision-card-settings";
import { OptimisticDeckDecisionContext } from "@/lib/optimistic-deck-decision";
import {
	DecisionContextRail,
	DecisionContextSection,
} from "@/components/decision-context-rail";
import { workActorReference } from "@/lib/work-actor";
import {
	DeckProgress,
	DeckCompletion,
	DeckCardSkeleton,
} from "@/components/deck-progress";
import { LearnedToday } from "@/components/learned-today";
import { DeckAttentionMetrics } from "@/components/deck-attention-metrics";
import {
	DeckCurationContext,
	DeckDraftContext,
	DeckFooterContext,
	DeckNoticeContext,
	CardFaceContext,
	type DeckCardDraft,
} from "@/components/deck-presentation-context";
import { CardContextFeedback } from "@/components/card-context-feedback";
import { DecisionClassCalibration } from "@/components/decision-class-calibration";
import { DecisionLearningContext } from "@/components/decision-learning-context";
import { DecisionLearningFeedback } from "@/components/decision-learning-feedback";
import {
	DeckClosure,
	ProposerContext,
	ShortcutTooltip,
} from "@/components/feed-deck-primitives";
import {
	createElement,
	lazy,
	memo,
	Suspense,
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
import { DecisionEnvelopeCard } from "@/components/decision-envelope-card";
import { WorkInteractionDecisionCard } from "@/components/work-interaction-decision-card";
import { ApprovalDecisionCard } from "@/components/work-decision-stack";
import { WorkDecisionCard } from "@/components/work-decision-card";
import { Button } from "@/components/kumo/button";
import {
	Collapsible,
	CollapsibleDefaultContent,
	CollapsibleDefaultTrigger,
} from "@/components/kumo/collapsible";
import { WorkReadRegion, WorkReadNotice } from "@/components/work-read-region";
import { Link } from "@/components/kumo/link";
import { Text } from "@/components/kumo/text";
import { osApi } from "@/lib/api";
import { osQuery } from "@/lib/os-query-options";
import { envelopeAnswer } from "@/lib/decision-deck";
import { DeckCardAgentContext } from "@/lib/deck-card-agent";
import { WorkApprovalDecisionCard } from "@/components/work-approval-decision-card";
import { OS_COPY, decisionText } from "@/shared/os-copy";
import { absoluteDate, absoluteTime } from "@/lib/time";
import { useDecisionDeck } from "./use-decision-deck";
import { revealDecisionCard } from "@/lib/reveal-decision-card";

const deadlineLabel = (deadline: string) =>
	/^\d{4}-\d{2}-\d{2}$/.test(deadline)
		? absoluteDate(deadline)
		: absoluteTime(deadline);

/** Widgets that use the arrow keys themselves, such as tabs and menus. */
const ARROW_OWNERS =
	"[role=radiogroup], [role=radio], [role=tablist], [role=tab], [role=listbox], [role=menu], [role=menubar], [role=menuitem], [role=slider], [role=grid], [role=tree], [role=dialog], [role=alertdialog]";

const FactoryCards = lazy(() =>
	import("@/components/card-review-app").then((module) => ({
		default: module.CardReviewApp,
	})),
);

/**
 * The coding tool whose mark a runner's question shows. A tedi runner has no
 * such mark: its card shows the asker's own avatar and name.
 */
function codingToolMark(metadata: unknown) {
	const runner = laneRequestHarness(metadata);
	return runner === "tedi" ? undefined : runner;
}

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
	refreshMs?: number;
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
	refreshMs,
}: {
	config: DecisionDeckConfig;
	workspaceId?: string;
	refreshMs?: number;
}) {
	const {
		deckRoot,
		client,
		optimisticIds,
		saving,
		factories,
		learningModel,
		mode,
		setMode,
		sessionLearningId,
		kind,
		setKind,
		source,
		setSource,
		contextQuestion,
		setContextQuestion,
		project,
		setProject,
		urgency,
		setUrgency,
		band,
		setBand,
		search,
		setSearch,
		setIndex,
		focusCard,
		setFocusCard,
		agentSlots,
		practice,
		setPractice,
		decisions,
		inbox,
		approvals,
		history,
		profile,
		projectNames,
		projectLabel,
		learningQuery,
		metrics,
		now,
		timeZone,
		practiceMode,
		waitingMode,
		rows,
		rank,
		matchesOtherFilters,
		available,
		filtered,
		filtersActive,
		progress,
		counting,
		countPartial,
		selected,
		focusedFactoryCard,
		cardSettingsOpen,
		setCardSettingsOpen,
		selectedViewKey,
		expiresAt,
		pastDeadline,
		expired,
		current,
		usesEnvelope,
		classId,
		instrumentationClassId,
		learning,
		clearFocusCard,
		next,
		previous,
		learningCard,
		later,
		show,
		optimisticDecision,
		cardType,
		faceState,
	} = useDecisionDeck(config, workspaceId, refreshMs);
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
	const laneFailureDecision =
		selected?.row?.request.creatorType === "system" &&
		selected.row.request.metadata.source === "lane-failure-limit";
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
				<DecisionDeckToolbar
					config={config}
					mode={mode}
					kind={kind}
					source={source}
					project={project}
					urgency={urgency}
					search={search}
					setMode={setMode}
					setKind={setKind}
					setSource={setSource}
					setProject={setProject}
					setUrgency={setUrgency}
					setSearch={setSearch}
					setIndex={setIndex}
					projects={["all", ...new Set(rows.map((row) => row.project))].map(
						(value) => ({
							value,
							label:
								value === "all"
									? decisionText("All projects")
									: (projectLabel(value) ??
										decisionText("Project unavailable")),
						}),
					)}
					projectName={
						projectLabel(project) ?? decisionText("Project unavailable")
					}
					sources={
						mode === "decide"
							? cardSourceOptions(factories.sources, factories.workspaceName)
							: []
					}
					priority={
						mode === "decide" && !decisions.pending && rows.length > 0
							? {
									rows: rows
										.filter(
											(row) =>
												matchesOtherFilters(row) &&
												!settledIds.includes(row.id),
										)
										.map(({ id, label, priority }) => ({
											id,
											label,
											priority,
										})),
									band,
									now,
									timeZone,
								}
							: undefined
					}
					onBandChange={onBandChange}
					onOpen={onOpen}
				/>
				{mode === "decide" && (
					<DeckReminders reminders={decisions.reminders} now={now} />
				)}
				{search.trim() && mode !== "history" && !filtered.length && (
					<Button
						variant="ghost"
						onClick={() => {
							clearFocusCard();
							setMode("history");
							setIndex(0);
						}}
					>
						{decisionText("Search decision history")}
					</Button>
				)}
				{(counting ||
					(progress.total > 0 &&
						!waitingMode &&
						(selected || (!decisions.failed && !learningQuery.isError)))) && (
					<DeckProgress
						counting={counting}
						partial={countPartial}
						total={progress.total}
						completed={progress.completed}
						position={Math.min(
							progress.total,
							progress.completed +
								(selected
									? filtered.findIndex((row) => row.id === selected.id) + 1
									: 0),
						)}
						filtered={filtersActive}
						saving={saving}
						paging={paging}
						leading={
							mode === "decide" ? (
								<DeckAskStrip card={selected} expiresAt={expiresAt} />
							) : undefined
						}
					/>
				)}
				{practiceMode && (
					<Text role="label" tone="secondary" className="fd-practice-notice">
						Practice only. Choices below stay in this preview and never approve
						Work, send messages or teach your real profile.
					</Text>
				)}
				{!practiceMode && (
					<WorkReadNotice
						failed={decisions.failed || learningQuery.isError}
						partial={rows.length > 0}
						errors={[
							inbox,
							decisions.approvalRequests,
							approvals,
							decisions.workApprovals,
							learningQuery,
						].map((query) => query?.error ?? query?.failureReason)}
						retrying={
							inbox.isFetching ||
							decisions.approvalRequests?.isFetching ||
							approvals.isFetching ||
							decisions.workApprovals.isFetching ||
							learningQuery.isFetching
						}
						retry={() => {
							void decisions.refetch();
							void learningQuery.refetch();
						}}
					/>
				)}
				{!selected &&
				!practiceMode &&
				(mode === "history"
					? history.isPending
					: decisions.pending || learningQuery.isPending) &&
				!(decisions.failed || learningQuery.isError) ? (
					<DeckCardSkeleton />
				) : waitingMode ? (
					<DeckWaitingList
						rows={filtered}
						onOpen={(cardId) => {
							setMode("decide");
							setIndex(0);
							setFocusCard(cardId);
						}}
						projectLabel={projectLabel}
						now={now}
					/>
				) : mode === "decide" &&
				  (selected?.id.startsWith("factory:") || focusedFactoryCard) ? (
					<div className="fd-deck-current">
						<Suspense fallback={<DeckCardSkeleton />}>
							{factories.pending ? (
								<DeckCardSkeleton />
							) : (
								<OptimisticDeckDecisionContext.Provider
									value={optimisticDecision}
								>
									<FactoryCards
										key={selected?.id ?? focusCard}
										inDeck
										routing={config.routing}
										classPolicies={config.classPolicies}
										config={{ version: 1, sources: factories.sources }}
										focusCardKey={(selected?.id ?? focusCard)!.slice(
											"factory:".length,
										)}
									/>
								</OptimisticDeckDecisionContext.Provider>
							)}
						</Suspense>
						{phonePaging}
					</div>
				) : mode === "decide" && focusCard && !selected ? (
					<div className="grid gap-3">
						<Text>
							{decisions.pending
								? "Opening that decision…"
								: "That decision is no longer available in this view."}
						</Text>
						{decisions.pending ? null : (
							<Button variant="outline" onClick={clearFocusCard}>
								{decisionText("Back to Decisions")}
							</Button>
						)}
					</div>
				) : selected ? (
					<div className="fd-deck-current">
						<DeckNoticeContext.Provider
							value={
								<>
									{!usesEnvelope && expired && (
										<Text>{OS_COPY.decisionDeck.expires(0)}</Text>
									)}
									{(selected.deadline || expiresAt) && (
										<DecisionContextSection title={decisionText("Dates")}>
											<dl className="fd-card-dates">
												{selected.deadline && (
													<>
														<dt>{decisionText("Due")}</dt>
														<dd>{deadlineLabel(selected.deadline)}</dd>
													</>
												)}
												{expiresAt && (
													<>
														<dt>{decisionText("Expires")}</dt>
														<dd>{absoluteTime(expiresAt)}</dd>
													</>
												)}
											</dl>
										</DecisionContextSection>
									)}
									{usesEnvelope && pastDeadline && (
										<p role="status">{OS_COPY.decisionDeck.revalidate}</p>
									)}
								</>
							}
						>
							<DeckCurationContext.Provider
								value={
									mode === "decide" &&
									!practiceMode &&
									!laneFailureDecision &&
									selected.row?.request ? (
										<DeckNotUseful
											key={`${selected.row.request.id}:${selected.row.request.version}`}
											request={selected.row.request}
											disabled={saving}
										/>
									) : null
								}
							>
								<DeckFooterContext.Provider
									value={
										<>
											{mode === "decide" &&
												!laneFailureDecision &&
												selected?.row?.request.kind === "question" &&
												selected.row.request.metadata.approvalOperation ===
													undefined && (
													<DeckStewardHandoff
														key={`${selected.row.request.id}:${selected.row.request.version}`}
														request={selected.row.request}
														reason={selected.priority.reason}
														onRouted={async () => {
															clearFocusCard();
															setIndex(0);
															await client.invalidateQueries({
																queryKey: osQuery.workInteractions.key(),
															});
														}}
													/>
												)}
											{mode === "decide" &&
												!laneFailureDecision &&
												selected?.row && (
													<CardSnooze
														key={`snooze:${selected.row.request.id}:${selected.row.request.version}`}
														request={selected.row.request}
														onSnoozed={async () => {
															clearFocusCard();
															setIndex(0);
															await client.invalidateQueries({
																queryKey: osQuery.workInteractions.key(),
															});
														}}
													/>
												)}
											{mode !== "history" &&
												!current?.options.some(
													(option) => option.intent === "later",
												) && (
													<ShortcutTooltip
														label={decisionText(
															"Not now · back next time you open Decisions",
														)}
														shortcut="L"
													>
														<Button
															variant="outline"
															data-deck-later
															onClick={() => later?.()}
														>
															{decisionText("Not now")}
														</Button>
													</ShortcutTooltip>
												)}
										</>
									}
								>
									{" "}
									<ProposerContext.Provider
										value={{
											source: selected.row
												? {
														channel: "Decision capture",
														capturedAt: selected.row.request.requestedAt,
														evidenceUrl: `/work/interactions/${selected.row.request.id}`,
													}
												: undefined,
											project: selected.project
												? projectLabel(selected.project)
												: undefined,
											projectId: projectNames.has(selected.project)
												? selected.project
												: undefined,
											requestingHarness: codingToolMark(
												selected.row?.request.metadata,
											),
											workItemTitle: selected.row?.workItem?.title,
											workItemId:
												selected.row?.workItem?.id ??
												selected.row?.request.workItemId ??
												undefined,
											actor: selected.row
												? workActorReference(
														selected.row.request.creatorType,
														selected.row.request.creatorId,
														{
															...selected.row.request.metadata,
															agentHarness:
																selected.row.creatorHarness ??
																selected.row.request.metadata.agentHarness,
														},
														selected.row.request.creatorSessionId,
													)
												: undefined,
										}}
									>
										<OptimisticDeckDecisionContext.Provider
											value={optimisticDecision}
										>
											<DeckDraftContext.Provider
												value={
													mode !== "history" && selectedCardKey
														? {
																key: selectedCardKey,
																read: (key) => drafts.current.get(key),
																write: (key, value) => {
																	if (value) drafts.current.set(key, value);
																	else drafts.current.delete(key);
																},
																clear: (key) => {
																	drafts.current.delete(key);
																},
															}
														: null
												}
											>
												<div
													key={selectedCardKey ?? selected.id}
													className="fd-decision-stack"
													data-has-next={filtered.length > 1}
													data-instant={mode === "decide"}
												>
													{mode === "history" ? (
														<WorkDecisionCard
															revisionTarget={
																selected.row
																	? {
																			requestId: selected.row.request.id,
																			version: selected.row.request.version,
																		}
																	: undefined
															}
															kind={current?.kind ?? "decision"}
															title={selected.label}
															askedBy={
																selected.row?.askedBy ??
																decisionText("Your tedi")
															}
															body={selected.row?.request.prompt}
															citedSources={
																<DecisionOutputSources
																	sources={current?.sources}
																	requestSources={
																		selected.row?.request.metadata
																			.decisionSources
																	}
																/>
															}
															why={
																<>
																	{selected.row && (
																		<p data-decision-outcome>
																			{
																				decisionOutcome(
																					selected.row.request,
																					selected.row.effectiveState,
																				)?.line
																			}
																		</p>
																	)}
																	<Link
																		href={`/work/interactions/${selected.id}`}
																	>
																		{decisionText(
																			"Read the saved answer and history",
																		)}
																	</Link>
																</>
															}
															disabled
															onDecision={async () => {}}
															onNext={next}
															onPrevious={previous}
														/>
													) : selected.id.startsWith("work-approval:") ? (
														<WorkApprovalDecisionCard
															row={decisions.work.find(
																(row) =>
																	`work-approval:${row.proposal.id}` ===
																	selected.id,
															)!}
															onNext={next}
															onPrevious={previous}
														/>
													) : selected.id.startsWith("approval:") ? (
														<ApprovalDecisionCard
															id={selected.id.slice("approval:".length)}
															onNext={next}
															onPrevious={previous}
														/>
													) : current &&
													  (practiceMode ||
															current.kind === "approval" ||
															current.kind === "adr" ||
															current.kind === "decision" ||
															current.options.some(
																(option) => option.effect,
															)) ? (
														<DecisionEnvelopeCard
															cardId={practiceMode ? undefined : selected.id}
															revisionTarget={
																selected.row
																	? {
																			requestId: selected.row.request.id,
																			version: selected.row.request.version,
																		}
																	: undefined
															}
															decision={current}
															requestSources={
																selected.row?.request.metadata?.decisionSources
															}
															defaultLowStakesToDelegate={
																config.defaultLowStakesToDelegate
															}
															askedBy={
																practiceMode
																	? decisionText("Example")
																	: (selected.row?.askedBy ??
																		decisionText("Your tedi"))
															}
															disabled={
																mode === "history" || (!practiceMode && expired)
															}
															onNext={next}
															onPrevious={previous}
															onDecision={async (
																feedback,
																choice,
																elapsedMs,
															) => {
																if (practiceMode) {
																	setPractice((value) => [
																		...value,
																		{
																			id: crypto.randomUUID(),
																			classId: current.classId,
																			choice,
																			signal: feedback.signal,
																			at: new Date().toISOString(),
																			elapsedMs,
																		},
																	]);
																	return;
																}
																const request = selected.row!.request;
																const result = await respondConfirmed(
																	osApi.workInteractions,
																	envelopeAnswer(
																		request,
																		current,
																		feedback,
																		choice,
																		elapsedMs,
																	),
																);
																// Outside the decide queue nothing removes the card
																// optimistically, so read the queue again.
																if (mode !== "decide")
																	void client.invalidateQueries({
																		queryKey: osQuery.workInteractions.key(),
																	});
																return result;
															}}
														/>
													) : (
														<WorkInteractionDecisionCard
															requestId={selected.id}
															preview={selected.row}
															askedBy={selected.row?.askedBy}
															autoFocus
															onNext={next}
															onPrevious={previous}
														/>
													)}
												</div>
											</DeckDraftContext.Provider>
										</OptimisticDeckDecisionContext.Provider>
									</ProposerContext.Provider>
								</DeckFooterContext.Provider>
							</DeckCurationContext.Provider>
						</DeckNoticeContext.Provider>
						{phonePaging}
						{mode === "history" ? (
							<div className="fd-deck-navigation">
								{pageButton("previous")}
								{pageButton("next")}
							</div>
						) : null}
					</div>
				) : (
					(practiceMode ||
						(mode === "history"
							? !history.isPending && !history.isError
							: !decisions.pending && !learningQuery.isPending)) &&
					(practiceMode || !(decisions.failed || learningQuery.isError)) &&
					(mode === "decide" &&
					progress.total > 0 &&
					progress.completed === progress.total ? (
						<DeckCompletion
							total={progress.total}
							filtered={filtersActive}
							saving={saving}
							onClearFilters={() => {
								setBand("all");
								setKind("all");
								setSource(ALL_CARD_SOURCES);
								setProject("all");
								setUrgency("all");
								setSearch("");
								setIndex(0);
							}}
						/>
					) : available.length > 0 ? (
						<Text>{OS_COPY.decisionDeck.noMatches}</Text>
					) : (
						<DeckClosure
							onHistory={() => {
								setMode("history");
								setIndex(0);
							}}
							summary={
								practiceMode
									? practice.length > 0
										? `${practice.length} practice choices in this preview.`
										: undefined
									: metrics.decisionsToday > 0
										? OS_COPY.feedDeckVisual.doneToday(metrics.decisionsToday)
										: undefined
							}
							streak={
								!practiceMode && config.gamification && metrics.streak > 0
									? OS_COPY.decisionDeck.streak(metrics.streak)
									: undefined
							}
						/>
					))
				)}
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
