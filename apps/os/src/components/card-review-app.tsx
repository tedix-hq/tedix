import { GadgetReviewFeedback } from "./card-review-gadget-feedback";
import { useFactoryDelivery } from "@/lib/use-factory-delivery";
import type {
	DecisionDeckConfig,
	DeckRoutingPolicy,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { DecisionRailContext } from "@/components/decision-rail-context";
import type {
	CardReviewConfig,
	CardReviewSource,
} from "@tedix/api-contract/schemas/os-card-review";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { useCallback, useContext, useEffect, useState } from "react";
import type {
	CardReviewActionResult,
	CardReviewController,
} from "./card-review-action-types";
import { buildCardReviewWebMcpTools } from "./card-review-webmcp-tools";
import { toast } from "@/components/kumo/toast";
import { osApi } from "@/lib/api";
import { errorMessage } from "@/lib/orpc-error";
import { cardActionKind } from "@tedix/api-contract/utils/card-review-run";
import {
	doItLabel,
	formatReason,
	plainWhy,
	reasonChips,
	snoozeUntil,
	type Verdict,
	verdictCells,
} from "@tedix/api-contract/utils/card-review";
import type {
	PendingRule,
	ReviewCard,
} from "@tedix/api-contract/utils/card-review-sheet";
import { workspaceSchedulesQueryOptions } from "@/lib/query-options/workspaces";
import { osQuery } from "@/lib/os-query-options";
import { dayAndTime } from "@/lib/workspace-schedules";
import { DecisionLearningFeedback } from "@/components/decision-learning-feedback";
import { decisionText } from "@/shared/os-copy-decisions";
import { copyText } from "@/hooks/use-copy-text";
import { useOsLocale } from "@/lib/use-os-locale";
import {
	canReviseFactoryCard,
	requestFactoryCardRevision,
} from "@/components/factory-card-revision-panel";
import { useAppWebMcpTools } from "@/lib/webmcp/use-app-webmcp-tools";
import { LoadingArea } from "@/components/loading-area";
import {
	CardReadNotice,
	WaitingList,
	LastResult,
	type NeedsAccess,
	PendingRules,
	CaughtUp,
} from "./card-review-panels";
import {
	type Cell,
	type DecidedEntry,
	type Tally,
	type UndoEntry,
	type VerdictWrite,
} from "./card-review-state";
import { useCardReviewGestures } from "./use-card-review-gestures";
import { useCardReviewSheets } from "./use-card-review-sheets";
import { useCardReviewQueue } from "./use-card-review-queue";
import { useCardReviewLearning } from "./use-card-review-learning";
import {
	type RunResult,
	useCardReviewRunAction,
} from "./use-card-review-run-action";
import { useCardReviewWrites } from "./use-card-review-writes";
import { CardReviewDeckView } from "./card-review-deck-view";
import { CardReviewSummary } from "./card-review-summary";
import { CardReviewOpenCard } from "./card-review-open-card";

/**
 * The card review app: one factory card at a time, decided by a swipe, a key
 * or a big button, with the verdict written into the card sheet's own cells.
 */
export function CardReviewApp({
	config,
	inDeck = false,
	routing,
	classPolicies,
	focusCardKey,
	onFocusHandled,
	reviewGadget,
}: {
	config: CardReviewConfig;
	inDeck?: boolean;
	routing?: DeckRoutingPolicy;
	classPolicies?: DecisionDeckConfig["classPolicies"];
	focusCardKey?: string;
	onFocusHandled?: () => void;
	/** The app this view runs as; shows the reviewer's feedback on its active review round. */
	reviewGadget?: { workspaceId: string; gadgetId: string };
}) {
	useOsLocale();
	const queryClient = useQueryClient();
	const rail = useContext(DecisionRailContext);
	const { learningEventId, recordChoice } = useCardReviewLearning();
	const sources = config.sources;
	const delivery = useFactoryDelivery(sources, classPolicies, routing);
	const {
		sheets,
		cards,
		allCards,
		missing,
		rules,
		loading,
		unreadable,
		retrying,
		retryFailed,
	} = useCardReviewSheets(sources);

	const {
		channels,
		activeChannel,
		setChannel,
		setSkipped,
		snoozes,
		saveSnoozes,
		snoozed,
		now,
		timeZone,
		queue,
		inChannel,
		decidedCount,
		hiddenOpen,
	} = useCardReviewQueue({
		cards,
		sources,
		quiet: delivery.quiet,
		inDeck,
		focusCardKey,
		routing,
	});
	const scheduleLists = useQueries({
		queries: [...new Set(sources.map((s) => s.workspaceId))].map((id) =>
			workspaceSchedulesQueryOptions(id),
		),
	});
	// The soonest enabled run across the source workspaces brings the next cards;
	// undefined until every source workspace's schedules have loaded.
	const nextRunAt = scheduleLists.some((list) => !list.isSuccess)
		? undefined
		: (scheduleLists
				.flatMap((list) => list.data?.items ?? [])
				.filter((schedule) => schedule.enabled && schedule.nextRunAt)
				.map((schedule) => schedule.nextRunAt!)
				.sort()[0] ?? null);
	const cardSheets = [
		...new Map(cards.map((card) => [card.outputId, card.sheetTitle])),
	];
	const [departingCard, setDepartingCard] = useState<ReviewCard | null>(null);
	// The Waiting list browses without a skip: browseKey pins the card on
	// screen and never writes a learning choice.
	const [browsing, setBrowsing] = useState(false);
	const [browseKey, setBrowseKey] = useState<string | null>(null);
	const card =
		departingCard ??
		(focusCardKey
			? queue.find((row) => row.key === focusCardKey)
			: browseKey
				? (queue.find((row) => row.key === browseKey) ?? queue[0])
				: queue[0]) ??
		null;
	const source = card ? sources[card.sourceIndex] : undefined;
	const actionLabel = card && source ? doItLabel(source, card) : null;
	const position = card ? queue.findIndex((row) => row.key === card.key) : -1;
	const canPage = !focusCardKey && position >= 0 && queue.length > 1;
	/** Show the previous or next waiting card; records no verdict, skip or learning event. */
	const page = (step: 1 | -1) => {
		if (!canPage) return;
		setBrowseKey(queue[(position + step + queue.length) % queue.length]!.key);
	};

	const [selectedChips, setSelectedChips] = useState<string[]>([]);
	const [note, setNote] = useState("");
	const [busy, setBusy] = useState(false);
	const [revisionPending, setRevisionPending] = useState(false);
	const [undo, setUndo] = useState<UndoEntry | null>(null);
	const [decided, setDecided] = useState<DecidedEntry[]>([]);
	const [running, setRunning] = useState<string | null>(null);
	const [needsAccess, setNeedsAccess] = useState<NeedsAccess | null>(null);
	const [lastResult, setLastResult] = useState<RunResult | null>(null);
	const [tally, setTally] = useState<Tally>({
		useful: 0,
		notUseful: 0,
		doIt: 0,
	});
	const cardKey = card?.key ?? null;
	useEffect(() => {
		setSelectedChips([]);
		setNote("");
	}, [cardKey]);

	const { writeRow, revertVerdict, decideRule } = useCardReviewWrites({
		sources,
		setBusy,
		setTally,
		setDecided,
	});
	const runCardAction = useCardReviewRunAction({
		setBusy,
		setRunning,
		setNeedsAccess,
		setLastResult,
		setUndo,
		setTally,
	});

	const decide = useCallback(
		async (
			verdict: Verdict["kind"],
			reasonOverride?: string,
		): Promise<CardReviewActionResult> => {
			if (!card || !source) return { ok: false, error: "No card is open" };
			if (busy) return { ok: false, error: "The last action is still saving" };
			if (revisionPending)
				return { ok: false, error: "Wait for the revised draft first" };
			if (verdict === "do_it" && actionLabel === null)
				return { ok: false, error: "This card has no action to do" };
			const reason = reasonOverride ?? formatReason(selectedChips, note);
			if (verdict === "do_it" && source.doIt === "run_skill") {
				const result = await runCardAction(
					card,
					source,
					cardActionKind(source, card),
					actionLabel ?? decisionText("Do it"),
					reason,
				);
				if (result.ok) await recordChoice(card, source, verdict, reason);
				return result;
			}
			if (verdict === "do_it" && source.doIt === "copy_and_open") {
				// Open first: a popup must start inside the user's gesture.
				if (card.link) window.open(card.link, "_blank", "noopener,noreferrer");
				if (card.draft && !(await copyText(card.draft)))
					toast.warning("Copy the draft by hand; the clipboard is blocked");
			}
			setBusy(true);
			try {
				const previous = await writeRow(
					card.outputId,
					card.rowIndex,
					verdictCells(source, card, { kind: verdict, reason }),
					`Card review: card ${card.number} marked ${verdict.replace("_", " ")}`,
				);
				const counted: keyof Tally =
					verdict === "useful"
						? "useful"
						: verdict === "not_useful"
							? "notUseful"
							: "doIt";
				const eventId = await recordChoice(card, source, verdict, reason);
				setTally((t) => ({ ...t, [counted]: t[counted] + 1 }));
				const written: VerdictWrite = {
					kind: "write",
					label:
						verdict === "useful"
							? decisionText("Marked useful")
							: verdict === "not_useful"
								? decisionText("Marked not useful")
								: source.doIt === "copy_and_open"
									? "Draft copied, marked done"
									: decisionText("Marked to do"),
					outputId: card.outputId,
					rowIndex: card.rowIndex,
					previous,
					counted,
					learningEventId: eventId,
				};
				setUndo(written);
				setDecided((entries) => [
					...entries.filter((entry) => entry.cardKey !== card.key),
					{
						...written,
						cardKey: card.key,
						title: card.action || plainWhy(card.why) || card.sourceText,
					},
				]);
				setSkipped((keys) => keys.filter((key) => key !== card.key));
				return { ok: true };
			} catch (error) {
				const message = errorMessage(error, "Try again in a moment.");
				toast.error("The verdict was not saved", { description: message });
				return { ok: false, error: `The verdict was not saved: ${message}` };
			} finally {
				setBusy(false);
			}
		},
		[
			actionLabel,
			busy,
			revisionPending,
			card,
			note,
			runCardAction,
			selectedChips,
			source,
			writeRow,
			queryClient,
			recordChoice,
		],
	);

	const snooze = useCallback((): CardReviewActionResult => {
		if (!card) return { ok: false, error: "No card is open" };
		const next = { ...snoozes, [card.key]: snoozeUntil(new Date()) };
		saveSnoozes(next);
		setUndo({
			kind: "snooze",
			label: decisionText("Snoozed until tomorrow"),
			key: card.key,
		});
		if (source) void recordChoice(card, source, "later");
		return { ok: true };
	}, [card, snoozes, saveSnoozes, source, recordChoice]);

	// After the owner allows organising, the action they chose runs again on a
	// fresh card face, so the earlier "allow first" note does not linger.
	const [allowedRetries, setAllowedRetries] = useState(0);
	const retryAfterAllow = useCallback(() => {
		const access = needsAccess;
		setNeedsAccess(null);
		setAllowedRetries((count) => count + 1);
		if (access && card?.key === access.cardKey)
			void decide("do_it", access.reason);
	}, [card?.key, decide, needsAccess]);

	const skip = useCallback((): CardReviewActionResult => {
		if (!card) return { ok: false, error: "No card is open" };
		if (queue.length < 2)
			return {
				ok: false,
				error: "This is the last card; there is none to skip to",
			};
		setSkipped((keys) => [...keys.filter((key) => key !== card.key), card.key]);
		setUndo({ kind: "skip", label: decisionText("Skipped"), key: card.key });
		if (source) void recordChoice(card, source, "skip");
		return { ok: true };
	}, [card, queue.length, source, recordChoice]);

	const undoLast = useCallback(async (): Promise<CardReviewActionResult> => {
		if (!undo) return { ok: false, error: "There is nothing to undo" };
		if (busy) return { ok: false, error: "The last action is still saving" };
		if (undo.kind === "snooze") {
			const next = { ...snoozes };
			delete next[undo.key];
			saveSnoozes(next);
		} else if (undo.kind === "skip") {
			setSkipped((keys) => keys.filter((key) => key !== undo.key));
		} else {
			const reverted = await revertVerdict(undo, "Card review: verdict undone");
			if (!reverted.ok) {
				toast.error("Undo failed", { description: reverted.error });
				return { ok: false, error: `Undo failed: ${reverted.error}` };
			}
		}
		setUndo(null);
		return { ok: true };
	}, [busy, snoozes, saveSnoozes, undo, revertVerdict]);

	/** Reopen a card decided in this session: clear its verdict and show it again. */
	const reopen = useCallback(
		async (entry: DecidedEntry) => {
			if (busy) return;
			const reverted = await revertVerdict(
				entry,
				"Card review: verdict reopened",
			);
			if (!reverted.ok) {
				toast.error("The card was not reopened", {
					description: reverted.error,
				});
				return;
			}
			setUndo((current) =>
				current?.kind === "write" &&
				current.outputId === entry.outputId &&
				current.rowIndex === entry.rowIndex
					? null
					: current,
			);
			setBrowseKey(entry.cardKey);
		},
		[busy, revertVerdict],
	);

	const chips = source
		? {
				useful: reasonChips(source, "useful"),
				notUseful: reasonChips(source, "notUseful"),
			}
		: { useful: [], notUseful: [] };
	const allChips = [...chips.notUseful, ...chips.useful];
	const toggleChip = (chip: string) =>
		setSelectedChips((current) =>
			current.includes(chip)
				? current.filter((c) => c !== chip)
				: [...current, chip],
		);

	// Agent tools drive the same state and callbacks as the buttons above.
	const controller: CardReviewController = {
		loading,
		card,
		ruleText: card ? rules.text.get(card.sourceIndex) : undefined,
		doIt: source?.doIt ?? null,
		doItLabel: actionLabel,
		reasonChips: chips,
		channel: activeChannel,
		channels,
		left: queue.length,
		total: inChannel.length,
		undoLabel: undo?.label ?? null,
		pendingRules: rules.pending,
		setVerdict: ({ verdict, chips: picked, note: text }) => {
			setSelectedChips(picked);
			setNote(text);
			return decide(verdict, formatReason(picked, text));
		},
		canRequestChanges: Boolean(
			card && source && canReviseFactoryCard(card, source),
		),
		requestChanges: async (instruction) => {
			const sheet = card && sheets.get(card.outputId);
			if (!card || !source || !sheet || !canReviseFactoryCard(card, source))
				return { ok: false, error: "This card has no draft to revise" };
			if (revisionPending)
				return { ok: false, error: "A revision of this card is still running" };
			try {
				await requestFactoryCardRevision(card.key, sheet.revision, {
					instruction,
				});
			} catch (error) {
				return { ok: false, error: (error as Error).message };
			}
			await Promise.all([
				queryClient.invalidateQueries({
					queryKey: osQuery.osWorkspaces.outputs.key(),
				}),
				queryClient.invalidateQueries({ queryKey: osQuery.attention.key() }),
			]);
			return { ok: true };
		},
		snooze,
		skip,
		undo: undoLast,
		setChannel,
		decideRule: (ruleKey, status) => {
			const rule = rules.pending.find((r) => r.key === ruleKey);
			return rule
				? decideRule(rule, status)
				: Promise.resolve<CardReviewActionResult>({
						ok: false,
						error: "That rule is not pending",
					});
		},
	};
	useAppWebMcpTools(
		"card-review",
		controller,
		(current) => buildCardReviewWebMcpTools(current, channels),
		[channels.join("\n")],
	);

	if (card && rail?.open)
		rail.openedBefore(`${card.outputId}:${card.rowIndex}`);

	const { rootRef, onKeyDown } = useCardReviewGestures({
		browsing,
		setBrowsing,
		hasCards: allCards.length > 0,
		page,
		decide,
		actionLabel,
		snooze,
		skip,
		undoLast,
		allChips,
		toggleChip,
	});

	const failed = unreadable.length > 0;
	const readFailure = failed && (
		<CardReadNotice
			failures={unreadable}
			retrying={retrying}
			onRetry={retryFailed}
		/>
	);
	const reviewed = tally.useful + tally.notUseful + tally.doIt;
	if (inDeck)
		return (
			<CardReviewDeckView
				learningEventId={learningEventId}
				sources={sources}
				routing={routing}
				classPolicies={classPolicies}
				readFailure={readFailure}
				card={card}
				source={source}
				actionLabel={actionLabel}
				sheetRevision={card ? sheets.get(card.outputId)?.revision : undefined}
				needsAccess={needsAccess}
				onAllowed={retryAfterAllow}
				allowedRetries={allowedRetries}
				pending={revisionPending || busy}
				onRevisionPending={setRevisionPending}
				loading={loading}
				focusCardKey={focusCardKey}
				hasCards={cards.length > 0}
				hasNext={queue.length > 1}
				reviewed={reviewed}
				onDeparting={setDepartingCard}
				onDecisionSettled={() => {
					setDepartingCard(null);
					if (focusCardKey) onFocusHandled?.();
				}}
				decide={decide}
				snooze={snooze}
			/>
		);

	return (
		<div
			ref={rootRef}
			tabIndex={-1}
			onKeyDown={onKeyDown}
			data-card-review
			className="mx-auto flex w-full max-w-xl min-w-0 flex-col gap-4 outline-none"
			aria-label={decisionText("Card review")}
		>
			<DecisionLearningFeedback eventId={learningEventId} />
			{rules.pending.length > 0 && (
				<PendingRules rules={rules.pending} onDecide={decideRule} />
			)}

			<CardReviewSummary
				sources={sources}
				routing={routing}
				classPolicies={classPolicies}
				channels={channels}
				activeChannel={activeChannel}
				onChannel={setChannel}
				hasCards={allCards.length > 0}
				waiting={queue.length}
				decidedCount={decidedCount}
				inChannel={inChannel}
				quiet={delivery.quiet}
				missing={missing}
				browsing={browsing}
				onBrowse={() => setBrowsing(true)}
			/>

			{lastResult && (
				<LastResult
					number={lastResult.number}
					label={lastResult.label}
					result={lastResult.result}
				/>
			)}

			{failed ? (
				readFailure
			) : loading && cards.length === 0 ? (
				<LoadingArea className="h-80" label={decisionText("Loading cards…")} />
			) : browsing ? (
				<WaitingList
					queue={queue}
					cards={allCards}
					sources={sources}
					now={now}
					onOpen={(key) => {
						setBrowseKey(key);
						setBrowsing(false);
					}}
					onBack={() => setBrowsing(false)}
				/>
			) : card && source ? (
				<CardReviewOpenCard
					card={card}
					source={source}
					ruleText={rules.text.get(card.sourceIndex)}
					sheetRevision={sheets.get(card.outputId)?.revision}
					needsAccess={needsAccess}
					onAllowed={retryAfterAllow}
					position={position}
					total={queue.length}
					canPage={canPage}
					onPage={page}
					chips={chips}
					allChips={allChips}
					selectedChips={selectedChips}
					onToggleChip={toggleChip}
					note={note}
					onNote={setNote}
					actionLabel={actionLabel}
					busy={busy}
					revisionPending={revisionPending}
					onRevisionPending={setRevisionPending}
					running={running === card.key}
					undo={undo}
					decide={(verdict) => void decide(verdict)}
					onSnooze={snooze}
					onSkip={skip}
					onUndo={undoLast}
				/>
			) : (
				<CaughtUp
					reviewed={reviewed}
					toDo={tally.doIt}
					snoozed={inChannel.filter(snoozed).length}
					hasCards={inChannel.length > 0}
					undo={undo}
					busy={busy}
					onUndo={undoLast}
					decided={decided}
					onReopen={(entry) => void reopen(entry)}
					nextRun={
						nextRunAt ? dayAndTime(nextRunAt, now, { timeZone }) : nextRunAt
					}
					hiddenOpen={hiddenOpen}
					channel={activeChannel}
					onShowAll={() => setChannel(null)}
					sheets={cardSheets}
				/>
			)}
			{reviewGadget && <GadgetReviewFeedback {...reviewGadget} />}
		</div>
	);
}
