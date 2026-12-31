import { useDeckDecision, useReconcileDeckRequest } from "./use-deck-decision";
import {
	decisionLearningReceipts,
	recordDeckLater,
	recordDeckVisit,
} from "./deck-learning-events";
import { projectDecisionDeck } from "./decision-deck-projection";
import { filterDecisionDeckQueue } from "./decision-deck-queue";
import { useCardSourceFilter } from "./use-card-source-filter";
import { useDecisionDeckCard } from "./use-decision-deck-card";
import type { DeckBandFilter } from "@/components/deck-priority-bands";
import { useCardSchedule } from "@/lib/use-card-schedule";
import { workRefreshOptions } from "@/lib/work-refresh";
import {
	DECK_DETAIL_WINDOW,
	prefetchDeckDetails,
} from "@/lib/deck-detail-prefetch";
import { DecisionRailContext } from "@/components/decision-rail-context";
import { useDeckProgress } from "@/lib/use-deck-progress";
import { useDecisionInstrumentation } from "@/lib/use-decision-instrumentation";
import { useContext, useEffect, useMemo, useRef, useState } from "react";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import {
	DEFAULT_DECK_ROUTING,
	type DecisionDeckConfig,
} from "@tedix/api-contract/schemas/os-decision-deck";
import { osQuery } from "@/lib/os-query-options";
import { projectListQueryOptions } from "@/lib/query-options/projects";
import { userProfileQueryOptions } from "@/lib/query-options/admin";
import {
	classReadiness,
	type DecisionLearningReceipt,
} from "@/lib/decision-deck";
import { buildDecisionDeckWebMcpTools } from "@/components/decision-deck-webmcp-tools";
import { useAppWebMcpTools } from "@/lib/webmcp/use-app-webmcp-tools";
import {
	createAgentSlot,
	type DeckCardAgentHandle,
	type DeckNotUsefulHandle,
} from "@/lib/deck-card-agent";
import { setPageFocus } from "@/lib/page-focus";
import { attentionMetrics } from "@/lib/deck-attention";
import { useDeckInbox } from "@/lib/shared-deck-inbox";
import { OS_COPY } from "@/shared/os-copy";
import { useVisibleCardSources } from "@/lib/use-visible-card-sources";
import { useOsLocale } from "@/lib/use-os-locale";
import { isRecord } from "@tedix/api-contract/utils/is-record";
import type { DecisionSaveReceiptData } from "./decision-save-receipt";

/**
 * Everything the Decisions deck decides before it draws: which cards are in the
 * queue, which one is on screen, how the filters and navigation move through
 * them, and the learning records and instrumentation for the card shown.
 * DecisionDeckApp only renders what this returns.
 */
export function useDecisionDeck(
	config: DecisionDeckConfig,
	workspaceId: string | undefined,
) {
	const deckRoot = useRef<HTMLDivElement>(null);
	const rail = useContext(DecisionRailContext);
	useOsLocale();
	const PROJECT_LABELS: Record<string, string> = OS_COPY.decisionDeck.projects;
	const client = useQueryClient();
	const { optimisticIds, saving, forCard } = useDeckDecision();
	const [saveReceipt, setSaveReceipt] = useState<{
		data: DecisionSaveReceiptData;
		key: number;
	} | null>(null);
	const recordSave = (receipt: DecisionSaveReceiptData) =>
		setSaveReceipt((previous) => ({
			data: receipt,
			key: (previous?.key ?? 0) + 1,
		}));
	const factories = useVisibleCardSources(
		config.factorySources,
		(source) => source.workspaceId,
	);
	const learningModel = useQuery({
		...osQuery.learningFeedback.model.queryOptions({ input: {} }),
		...workRefreshOptions,
	});
	const [mode, setMode] = useState("decide");
	const [sessionLearningId, setSessionLearningId] = useState<string | null>(
		null,
	);
	const [kind, setKind] = useState("all");
	const [source, setSource] = useCardSourceFilter();
	const [contextQuestion, setContextQuestion] = useState<string | null>(null);
	const [project, setProject] = useState(config.projectId ?? "all");
	const [urgency, setUrgency] = useState("all");
	const [band, setBand] = useState<DeckBandFilter>("all");
	const [search, setSearch] = useState("");
	const [historySearch, setHistorySearch] = useState("");
	useEffect(() => {
		if (mode !== "history") return;
		const timer = setTimeout(() => setHistorySearch(search.trim()), 200);
		return () => clearTimeout(timer);
	}, [mode, search]);
	const [index, setIndex] = useState(0);
	const [focusCard, setFocusCard] = useState(() =>
		new URLSearchParams(globalThis.location.hash.slice(1)).get("card"),
	);
	useEffect(() => {
		const sync = () =>
			setFocusCard(
				new URLSearchParams(globalThis.location.hash.slice(1)).get("card"),
			);
		globalThis.addEventListener("hashchange", sync);
		return () => globalThis.removeEventListener("hashchange", sync);
	}, []);
	const [agentSlots] = useState(() => ({
		card: createAgentSlot<DeckCardAgentHandle>(),
		notUseful: createAgentSlot<DeckNotUsefulHandle>(),
	}));
	const [practice, setPractice] = useState<DecisionLearningReceipt[]>([]);
	const [skipped, setSkipped] = useState<string[]>([]);
	const pinnedOrder = useRef({
		mode,
		order: new Map<string, number>(),
	});
	const decisions = useDeckInbox(config, "deck");
	const { inbox, approvals } = decisions;
	const history = useQuery({
		...osQuery.workInteractions.listInbox.queryOptions({
			input: {
				projectId: config.projectId,
				limit: config.limit,
				states: ["resolved", "cancelled", "expired"],
				subjectSearch: historySearch || undefined,
			},
		}),
		enabled: mode === "history",
		...workRefreshOptions,
	});
	const profile = useQuery(userProfileQueryOptions());
	const projects = useQuery(projectListQueryOptions(100));
	const projectNames = new Map(
		(projects.data?.data ?? []).map((row) => [row.id, row.name]),
	);
	const projectLabel = (id: string) =>
		projectNames.get(id) ??
		PROJECT_LABELS[id] ??
		(selectedProject.data?.id === id ? selectedProject.data.name : undefined);
	const learningQuery = useQuery({
		...osQuery.learningFeedback.listInteractions.queryOptions({
			input: { scopeKind: "personal", limit: 200 },
		}),
		...workRefreshOptions,
	});
	const receipts = decisionLearningReceipts(learningQuery.data?.events ?? []);
	const metrics = attentionMetrics(
		learningQuery.data?.events ?? [],
		new Date(),
		DEFAULT_DECK_ROUTING.version,
	);
	const { now, timeZone } = useCardSchedule();
	const visitId = useRef(crypto.randomUUID());
	useEffect(() => {
		if (profile.data?.id) recordDeckVisit(client, visitId.current);
	}, [profile.data?.id, client]);
	const practiceMode = mode === "practice";
	const waitingMode = mode === "waiting";
	// Answering or paging a card changes none of these, so the queue keeps its
	// projection across those renders.
	const { requests, work, factoryCards, factoryWaiting } = decisions;
	const runtime = decisions.approvals.data;
	const {
		rows: projectedRows,
		rank,
		compare,
	} = useMemo(
		() =>
			projectDecisionDeck({
				config,
				mode,
				decisions: {
					requests,
					work,
					approvals: { data: runtime },
					factoryCards,
					factoryWaiting,
				},
				history: history.data?.data ?? [],
				learningModel: learningModel.data,
				now,
				timeZone,
			}),
		[
			config,
			mode,
			requests,
			work,
			runtime,
			factoryCards,
			factoryWaiting,
			history.data,
			learningModel.data,
			now,
			timeZone,
		],
	);
	// The agent tool answers "what is waiting?" in any mode. Outside the waiting
	// view the overview is projected only when the tool reads it.
	const settleWaiting = (waiting: typeof projectedRows) =>
		waiting.toSorted(compare).filter((row) => !optimisticIds.includes(row.id));
	const waitingView = waitingMode ? settleWaiting(projectedRows) : null;
	const waitingRows = () =>
		waitingView ??
		settleWaiting(
			projectDecisionDeck({
				config,
				mode: "waiting",
				decisions,
				history: [],
				learningModel: learningModel.data,
				now,
				timeZone,
			}).rows,
		);
	if (pinnedOrder.current.mode !== mode)
		pinnedOrder.current = { mode, order: new Map() };
	// Wait for the inbox and approvals before pinning the first card's position.
	const counting = mode === "decide" && decisions.queuePending;
	const {
		rows,
		detailsOnly,
		available,
		filtered,
		remaining,
		filtersActive,
		matchesFilters,
		matchesOtherFilters,
	} = filterDecisionDeckQueue({
		projectedRows,
		compare,
		mode,
		filters: { band, kind, source, project, urgency, search },
		pinned:
			counting && pinnedOrder.current.order.size === 0
				? null
				: pinnedOrder.current.order,
		optimisticIds,
		skipped,
	});
	const progress = useDeckProgress(
		`${workspaceId}:${profile.data?.id}:${mode}`,
		available,
		matchesFilters,
		filtersActive ? filtered.length : remaining,
	);
	// Until the inbox and approvals have answered, a count would climb (1 of 1,
	// then 1 of 99…), so the counter says it is still counting instead. Factory
	// card sheets load slowly (outputs, then every sheet), so they do not hold
	// the counter back: it shows "+" until they arrive.
	const countPartial =
		mode === "decide" && !counting && decisions.factoryPending;
	const selected = waitingMode
		? undefined
		: mode === "decide" && focusCard
			? [...filtered, ...detailsOnly].find((row) => row.id === focusCard)
			: counting && pinnedOrder.current.order.size === 0
				? undefined
				: filtered[Math.min(index, Math.max(0, filtered.length - 1))];
	// A factory card routing kept out of the decide queue can still be opened
	// from the Waiting list: show it through the same in-deck review view.
	const focusedFactoryKey =
		mode === "decide" && focusCard?.startsWith("factory:")
			? focusCard.slice("factory:".length)
			: null;
	const focusedFactoryCard =
		focusedFactoryKey !== null &&
		!selected &&
		decisions.factoryWaiting.some((card) => card.key === focusedFactoryKey);
	const selectedFocus = mode === "history" ? undefined : selected;
	const railOpenedBeforeDecision = selected
		? (rail?.openedBefore(selected.id) ?? false)
		: false;
	useReconcileDeckRequest(
		mode === "decide" ? selected?.row?.request.id : undefined,
	);
	const { selectedSourceVersion, ...cardState } = useDecisionDeckCard({
		config,
		mode,
		selected,
		userId: profile.data?.id,
		railOpenedBeforeDecision,
		now,
		timeZone,
	});
	const { classId, current, selectedViewKey } = cardState;
	const selectedProject = useQuery({
		...osQuery.projects.get.queryOptions({
			input: { id: selected?.project ?? "" },
		}),
		enabled: Boolean(
			selected?.project &&
			/^[0-9a-f-]{36}$/i.test(selected.project) &&
			!projectNames.has(selected.project),
		),
	});
	const prefetchIds = filtered
		.slice(
			Math.max(
				0,
				filtered.findIndex((row) => row.id === selected?.id),
			),
		)
		.slice(0, DECK_DETAIL_WINDOW)
		.map((row) => row.id)
		.join(",");
	useEffect(() => {
		if (mode !== "decide" || !prefetchIds) return;
		return prefetchDeckDetails(client, prefetchIds.split(","));
	}, [client, mode, prefetchIds]);
	const instrumentationClassId =
		current?.classId ??
		(typeof selected?.row?.request.metadata.decisionClass === "string"
			? selected.row.request.metadata.decisionClass
			: (selected?.row?.request.kind ?? selected?.kind));
	useDecisionInstrumentation({
		enabled:
			mode === "decide" && Boolean(profile.data?.id) && !decisions.failed,
		scopeKey: `${globalThis.location.host}:${workspaceId}:${profile.data?.id}`,
		root: deckRoot,
		cardId: selected?.id,
		sourceVersion:
			selected?.row?.request.version ??
			decisions.work.find(
				(row) => `work-approval:${row.proposal.id}` === selected?.id,
			)?.proposal.version ??
			null,
		position: selected
			? filtered.findIndex((row) => row.id === selected.id)
			: 0,
		railOpened: railOpenedBeforeDecision,
		timezone: learningModel.data?.config.timezone ?? "UTC",
		ranking: {
			version: "decision-learning-v1",
			score:
				selected && learningModel.data?.config.enabled
					? rank(selected).score
					: null,
			features: selected ? rank(selected).factors : [],
		},
		candidates: rows.map((row) => ({
			id: row.id,
			score: learningModel.data?.config.enabled ? rank(row).score : null,
			position: filtered.some((candidate) => candidate.id === row.id)
				? filtered.findIndex((candidate) => candidate.id === row.id)
				: null,
			reason:
				row.id === selected?.id
					? "shown"
					: !filtered.some((candidate) => candidate.id === row.id)
						? "filtered"
						: !available.some((candidate) => candidate.id === row.id)
							? "batched"
							: filtered.findIndex((candidate) => candidate.id === row.id) >
								  filtered.findIndex(
										(candidate) => candidate.id === selected?.id,
								  )
								? "shown_later"
								: "ranked_lower",
		})),
		candidateSetComplete:
			!inbox.data?.nextCursor &&
			!decisions.queuePending &&
			!decisions.queueFailed &&
			factories.sources.length === 0,
	});
	const historicalLearning = classId
		? classReadiness(
				practiceMode ? practice : receipts,
				classId,
				config.classPolicies[classId]?.unchangedThreshold ??
					config.unchangedThreshold,
			)
		: null;
	const learnedReadiness = learningModel.data?.readiness.find(
		(r) => r.classId === classId,
	);
	const learning =
		!practiceMode && learningModel.data?.config.enabled && historicalLearning
			? {
					...historicalLearning,
					unchanged: learnedReadiness?.unchanged ?? 0,
					ready: learnedReadiness?.ready ?? false,
				}
			: historicalLearning;
	const clearFocusCard = () => {
		if (!focusCard) return;
		setFocusCard(null);
		globalThis.history.replaceState(
			globalThis.history.state,
			"",
			`${globalThis.location.pathname}${globalThis.location.search}`,
		);
	};
	const next = () => {
		clearFocusCard();
		if (mode === "history")
			setIndex((value) => Math.min(filtered.length - 1, value + 1));
		else if (selected) {
			if (practiceMode) setSkipped((value) => [...value, selected.id]);
			else {
				setIndex(
					(filtered.findIndex((row) => row.id === selected.id) + 1) %
						Math.max(1, filtered.length),
				);
				return;
			}
			setIndex(0);
		}
	};
	const previous = () => {
		clearFocusCard();
		const position = filtered.findIndex((row) => row.id === selected?.id);
		// Deciding wraps both ways, like next; history stops at the newest.
		setIndex(
			mode === "history"
				? Math.max(0, position - 1)
				: (position - 1 + filtered.length) % Math.max(1, filtered.length),
		);
	};
	// What the learning records need to name the card on screen.
	const learningCard = (card: NonNullable<typeof selected>) => ({
		client,
		cardId: card.id,
		classId: classId ?? card.kind,
		sourceVersion: selectedSourceVersion,
		viewKey: selectedViewKey,
		railOpened: railOpenedBeforeDecision,
		onLearningEvent: setSessionLearningId,
	});
	const later =
		mode !== "history" && selected
			? () => {
					if (!practiceMode)
						recordDeckLater({
							...learningCard(selected),
							projectId: selected.project,
						});
					next();
				}
			: null;
	const show = (cardId: string) => {
		if (mode === "decide" && band !== "all") {
			setBand("all");
			setFocusCard(cardId);
			return [...rows, ...detailsOnly].some((row) => row.id === cardId);
		}
		if (detailsOnly.some((row) => row.id === cardId)) {
			setFocusCard(cardId);
			return true;
		}
		const position = filtered.findIndex((row) => row.id === cardId);
		if (position < 0) return false;
		if (mode === "decide") setFocusCard(cardId);
		else setIndex(position);
		return true;
	};
	useEffect(() => {
		setPageFocus(
			selectedFocus
				? {
						type: "decision-card",
						id: selectedFocus.id,
						label: selectedFocus.label,
					}
				: null,
		);
	}, [selectedFocus?.id, selectedFocus?.label]);
	useEffect(() => () => setPageFocus(null), []);
	useAppWebMcpTools(
		"decision_deck",
		{
			mode,
			card: selected
				? {
						id: selected.id,
						kind: selected.kind,
						label: selected.label,
						decision: current ?? null,
					}
				: null,
			readiness: learning,
			remaining: available.length,
			queue: filtered.slice(0, 20).map((row) => ({
				id: row.id,
				label: row.label.slice(0, 160),
			})),
			get waiting() {
				return waitingRows().map((row) => ({
					id: row.id,
					kind: row.kind,
					askKind: row.askKind,
					label: row.label.slice(0, 160),
					source: row.sourceLabel,
					project: projectLabel(row.project) ?? row.project,
					requestedAt: row.requestedAt,
					deadline: row.deadline,
					overdue: row.overdue,
					expired: row.expired ?? false,
					costOfWaiting: row.costOfWaiting,
				}));
			},
			agent: agentSlots.card.get,
			notUseful: agentSlots.notUseful.get,
			later,
			show,
		},
		buildDecisionDeckWebMcpTools,
		[],
	);
	const optimisticDecision = forCard(
		mode === "decide" ? (selected?.id ?? null) : null,
		() => {
			clearFocusCard();
			setIndex(0);
		},
		() => {
			if (selected) setFocusCard(selected.id);
		},
		(answer, result) => {
			if (!selected) return;
			const workApproval = decisions.work.find(
				({ proposal }) => `work-approval:${proposal.id}` === selected.id,
			);
			const href = selected.row
				? `/work/interactions/${selected.row.request.id}`
				: workApproval
					? `/work/items/${workApproval.workItem.id}`
					: selected.id.startsWith("approval:")
						? `/work?tab=needs-you&type=approvals&approval=${selected.id.slice("approval:".length)}`
						: undefined;
			if (!href) return;

			const effect = current?.options.find(
				(option) => option.id === answer.id,
			)?.effect;
			const response = isRecord(result) ? result.response : undefined;
			const metadata = isRecord(response) ? response.metadata : undefined;
			const receipt = isRecord(metadata) ? metadata.decisionEffect : undefined;
			// The reply stays in history. Only reverse the filing, and only when
			// Tedix confirms the move and can check that it hasn't moved again.
			const restoreFiling =
				effect?.kind === "file_request" &&
				effect.projectId !== effect.expectedProjectId &&
				isRecord(receipt) &&
				receipt.kind === effect.kind &&
				receipt.status === "succeeded" &&
				receipt.targetId === effect.requestId &&
				receipt.projectId === effect.projectId
					? {
							id: effect.requestId,
							projectId: effect.expectedProjectId,
							expectedProjectId: effect.projectId,
						}
					: undefined;
			recordSave({ label: answer.label, href, restoreFiling });
		},
	);

	return {
		deckRoot,
		client,
		optimisticIds,
		saveReceipt,
		recordSave,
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
		detailsOnly,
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
		...cardState,
		instrumentationClassId,
		learning,
		clearFocusCard,
		next,
		previous,
		learningCard,
		later,
		show,
		optimisticDecision,
	};
}

export type DecisionDeck = ReturnType<typeof useDecisionDeck>;
