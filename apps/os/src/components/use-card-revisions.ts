import { useState, useEffect, useContext, useRef, type RefObject } from "react";
import { DecisionAttentionContext } from "./decision-attention-context";
import {
	useMutation,
	useInfiniteQuery,
	useQueryClient,
	type UseMutationResult,
} from "@tanstack/react-query";
import {
	cardRevisionDiff,
	cardRevisionHunks,
	keepOriginalHunks,
	proposalRevisionHunks,
	keepOriginalProposalHunks,
	proposalRevisionBody,
} from "@/lib/card-revision-diff";
import { OS_COPY } from "@/shared/os-copy";
import type { CardFeedbackAnchor } from "@tedix/api-contract/schemas/card-revisions";
import { DecisionCardPresentationSchema } from "@tedix/api-contract/schemas/decision-card-presentation";
import { osApi } from "@/lib/api";
import { osQuery, type ClientInput } from "@/lib/os-query-options";
import { workAttentionQueryOptions } from "@/lib/query-options/work-operations";
import { workRefreshOptions } from "@/lib/work-refresh";
import {
	CARD_SECRET_MESSAGE,
	containsCardSecret,
} from "@tedix/api-contract/utils/card-secrets";
import type { CardRevisionTarget } from "@/components/card-revision-panel";

export type CardRevisionsState = ReturnType<typeof useCardRevisions>;

// Replay the submitted payload, including its version checks, after a failure.
function revisionAction<Data, Input, Args extends unknown[]>(
	mutation: UseMutationResult<Data, Error, Input>,
	prepare: (...args: Args) => Input,
) {
	return {
		...mutation,
		mutate: (...args: Args) => mutation.mutate(prepare(...args)),
		retry: () => {
			if (mutation.variables !== undefined) mutation.mutate(mutation.variables);
		},
	};
}

export function useCardRevisions({
	target,
	disabled,
	onRevising,
	cardRef,
	onOpen,
	contentKind,
	openRequest,
}: {
	target: CardRevisionTarget;
	disabled: boolean;
	onRevising?: (pending: boolean) => void;
	cardRef?: RefObject<HTMLElement | null>;
	onOpen?: () => void;
	contentKind: "email" | "plan" | "text";
	openRequest: number;
}) {
	const client = useQueryClient();
	const attention = useContext(DecisionAttentionContext);
	const mountedAt = useRef(Date.now());
	const [open, setOpen] = useState(false);
	const [instruction, setInstruction] = useState("");
	const [optimistic, setOptimistic] = useState(false);
	const panel = useRef<HTMLElement>(null);
	const input = useRef<HTMLInputElement>(null);
	const [focusRequest, setFocusRequest] = useState(0);
	useEffect(() => {
		if (!openRequest) return;
		setOpen(true);
		setFocusRequest((value) => value + 1);
	}, [openRequest]);
	useEffect(() => {
		if (!focusRequest) return;
		// Native key handlers can reach a frame before React mounts the input.
		const frame = requestAnimationFrame(() => input.current?.focus());
		return () => cancelAnimationFrame(frame);
	}, [focusRequest]);
	const [anchors, setAnchors] = useState<CardFeedbackAnchor[]>([]);
	const [chips, setChips] = useState<string[]>([]);
	const [selection, setSelection] = useState<{
		anchor: CardFeedbackAnchor;
		top: number;
		left: number;
	} | null>(null);
	const [comment, setComment] = useState("");
	const selectionDialog = useRef<HTMLDivElement>(null);
	const selectionReturnFocus = useRef<HTMLElement | null>(null);
	const field = contentKind === "plan" ? "plan" : "draft";
	const options = OS_COPY.cardRevisionChips[contentKind];
	const selectionOpen = selection !== null;
	useEffect(() => {
		if (selectionOpen)
			selectionReturnFocus.current =
				document.activeElement instanceof HTMLElement
					? document.activeElement
					: null;
		const frame = requestAnimationFrame(() => {
			if (selectionOpen) {
				selectionDialog.current?.focus();
				return;
			}
			selectionReturnFocus.current?.focus();
			selectionReturnFocus.current = null;
		});
		return () => cancelAnimationFrame(frame);
	}, [selectionOpen]);
	const commentLimitReached = anchors.length >= 20;
	const addComment = (chip?: string) => {
		if (!selection || (!chip && !comment.trim()) || commentLimitReached) return;
		setAnchors([
			...anchors,
			{ ...selection.anchor, ...(chip ? { chip } : { note: comment.trim() }) },
		]);
		setSelection(null);
		window.getSelection()?.removeAllRanges();
		setComment("");
		setOpen(true);
		onOpen?.();
	};

	const history = useInfiniteQuery({
		...osQuery.workInteractions.cardHistory.infiniteOptions({
			input: (beforeRevision: number | undefined) => ({
				requestId: target.requestId,
				beforeRevision,
			}),
			initialPageParam: undefined,
			getNextPageParam: (page) => page.nextBeforeRevision ?? undefined,
		}),
		...workRefreshOptions,
		refetchInterval: (query) =>
			!document.hidden && query.state.data?.pages[0]?.pending ? 2000 : 120000,
	});
	useEffect(() => {
		const card =
			cardRef?.current ?? panel.current?.parentElement?.closest("section");
		if (!card) return;
		const select = () => {
			if (disabled || optimistic || history.data?.pages[0]?.pending) return;
			const selected = window.getSelection();
			if (!selected || selected.isCollapsed || !selected.rangeCount) return;
			const range = selected.getRangeAt(0);
			const content = card.querySelector("[data-card-feedback-content]");
			if (!content?.contains(range.commonAncestorContainer)) return;
			const quote = selected.toString();
			if (!quote.trim() || quote.length > 8000) return;
			const before = range.cloneRange();
			before.selectNodeContents(content);
			before.setEnd(range.startContainer, range.startOffset);
			const after = range.cloneRange();
			after.selectNodeContents(content);
			after.setStart(range.endContainer, range.endOffset);
			const rect = range.getBoundingClientRect();
			setSelection({
				anchor: {
					quote,
					prefix: before.toString().slice(-200),
					suffix: after.toString().slice(0, 200),
					field,
				},
				top: Math.max(16, Math.min(rect.bottom + 8, window.innerHeight - 200)),
				left: Math.max(16, Math.min(rect.left, window.innerWidth - 336)),
			});
		};
		const keyboard = (event: KeyboardEvent) => {
			if (event.key === "Escape") {
				window.getSelection()?.removeAllRanges();
				setSelection(null);
				return;
			}
			if (
				event.key.toLowerCase() !== "c" ||
				event.ctrlKey ||
				event.metaKey ||
				event.altKey ||
				disabled ||
				optimistic ||
				history.data?.pages[0]?.pending ||
				(event.target as Element).closest(
					"input,textarea,button,a,[contenteditable=true]",
				)
			)
				return;
			event.preventDefault();
			setOpen(true);
			onOpen?.();
			setFocusRequest((request) => request + 1);
		};
		card.addEventListener("mouseup", select);
		card.addEventListener("keyup", select);
		card.addEventListener("keydown", keyboard);
		const touchSelection = window.matchMedia("(pointer: coarse)").matches;
		if (touchSelection) document.addEventListener("selectionchange", select);
		return () => {
			card.removeEventListener("mouseup", select);
			card.removeEventListener("keyup", select);
			card.removeEventListener("keydown", keyboard);
			if (touchSelection)
				document.removeEventListener("selectionchange", select);
		};
	}, [disabled, optimistic, field, history.data, cardRef, onOpen]);
	const revisions = (
		history.data?.pages.flatMap((page) => page.revisions) ?? []
	).sort((a, b) => a.revision - b.revision);
	const current = revisions.at(-1);
	const keptHunks = current?.keptHunks ?? [];
	const reviewed = keptHunks.length
		? revisions.find(
				(revision) => revision.revision === keptHunks[0]!.fromRevision,
			)
		: current;
	const previous = revisions.find(
		(revision) => revision.revision === (reviewed?.revision ?? 0) - 1,
	);
	const hunks =
		reviewed && previous
			? reviewed.proposal && previous.proposal
				? proposalRevisionHunks(previous.proposal, reviewed.proposal)
				: cardRevisionHunks(previous.body, reviewed.body)
			: [];
	const [showClean, setShowClean] = useState(false);
	const [historyOpen, setHistoryOpen] = useState(false);
	const [compareBefore, setCompareBefore] = useState<number>();
	const [compareAfter, setCompareAfter] = useState<number>();
	const left =
		revisions.find((revision) => revision.revision === compareBefore) ??
		revisions.at(-2);
	const right =
		revisions.find((revision) => revision.revision === compareAfter) ?? current;
	const comparison =
		left && right ? cardRevisionDiff(left.body, right.body) : [];

	const revising = Boolean(history.data?.pages[0]?.pending) || optimistic;
	useEffect(() => {
		if (current && current.revision > 1)
			void client.invalidateQueries({
				queryKey: osQuery.workInteractions.key({ type: "query" }),
			});
	}, [current?.id, client]);
	useEffect(() => {
		onRevising?.(revising);
		return () => onRevising?.(false);
	}, [revising, onRevising]);
	const refresh = () =>
		Promise.all([
			client.invalidateQueries({ queryKey: osQuery.workInteractions.key() }),
			client.invalidateQueries({ queryKey: osQuery.attention.key() }),
			client.invalidateQueries({ queryKey: osQuery.learningFeedback.key() }),
			client.invalidateQueries(workAttentionQueryOptions()),
		]);
	const prepareChanges = (): ClientInput<
		typeof osApi.workInteractions.requestCardChanges
	> | null =>
		containsCardSecret([instruction, anchors, chips])
			? null
			: {
					requestId: target.requestId,
					expectedRequestVersion: target.version,
					instruction:
						instruction.trim() ||
						chips.join(", ") ||
						"Revise the quoted passages using the attached comments.",
					field,
					chips,
					anchors,
				};
	const changes = useMutation({
		mutationFn: async (input: ReturnType<typeof prepareChanges>) => {
			if (!input) throw new Error(CARD_SECRET_MESSAGE);
			setOptimistic(true);
			const decidedAt = Date.now();
			await osApi.workInteractions.requestCardChanges(input);
			attention?.({
				action: "request_changes",
				intent: "change",
				signal: "edited",
				decidedAt,
				elapsedMs: decidedAt - mountedAt.current,
			});
		},
		onSuccess: async () => {
			setOpen(false);
			setInstruction("");
			setAnchors([]);
			setChips([]);
			setSelection(null);
			await refresh();
			setOptimistic(false);
		},
		onError: () => setOptimistic(false),
	});
	const rules = history.data?.pages[0]?.styleRules ?? [];
	const [justThisRevision, setJustThisRevision] = useState<number>();
	const prepareRemember = () => ({
		requestId: target.requestId,
		expectedRevision: current!.revision,
		contentKind,
	});
	const remember = useMutation({
		mutationFn: (input: ReturnType<typeof prepareRemember>) =>
			osApi.workInteractions.rememberCardStyle(input),
		onSuccess: refresh,
	});
	const prepareRuleReview = (input: {
		ruleId: string;
		decision: "keep" | "not_true";
	}) => ({ requestId: target.requestId, ...input });
	const reviewRule = useMutation({
		mutationFn: (input: ReturnType<typeof prepareRuleReview>) =>
			osApi.workInteractions.reviewCardStyleRule(input),
		onSuccess: refresh,
	});
	const prepareRegenerate = () => ({
		requestId: target.requestId,
		expectedRequestVersion: target.version,
	});
	const regenerate = useMutation({
		mutationFn: (input: ReturnType<typeof prepareRegenerate>) =>
			osApi.workInteractions.regenerateCard(input),
		onSuccess: refresh,
	});
	const regenerated = regenerate.data
		? DecisionCardPresentationSchema.safeParse(
				regenerate.data.metadata?.cardPresentation,
			).data
		: undefined;
	const prepareRestore = (revision: number) => ({
		...prepareRegenerate(),
		expectedRevision: current?.revision ?? 0,
		restoreRevision: revision,
	});
	const restore = useMutation({
		mutationFn: (input: ReturnType<typeof prepareRestore>) =>
			osApi.workInteractions.reviseCard(input),
		onSuccess: refresh,
	});
	const prepareKeep = (index: number) => {
		const hunk = hunks.find((hunk) => hunk.index === index)!;
		const kept = [
			...keptHunks,
			{
				fromRevision: reviewed!.revision,
				index,
				original: hunk.original,
				replacement: hunk.replacement,
			},
		];
		const keptIndexes = kept.map((hunk) => hunk.index);
		const proposal =
			reviewed!.proposal && previous?.proposal
				? keepOriginalProposalHunks(
						previous.proposal,
						reviewed!.proposal,
						keptIndexes,
					)
				: undefined;
		return {
			requestId: target.requestId,
			expectedRequestVersion: target.version,
			expectedRevision: current!.revision,
			body: proposal
				? proposalRevisionBody(proposal)
				: keepOriginalHunks(hunks, keptIndexes),
			proposal,
			keptHunks: kept,
			summary: `Kept original wording in ${kept.length} ${kept.length === 1 ? "change" : "changes"}.`,
		};
	};
	const keep = useMutation({
		mutationFn: (input: ReturnType<typeof prepareKeep>) =>
			osApi.workInteractions.reviseCard(input),
		onSuccess: refresh,
	});
	return {
		panel,
		input,
		open,
		setOpen,
		instruction,
		setInstruction,
		anchors,
		setAnchors,
		chips,
		setChips,
		selection,
		setSelection,
		selectionOpen,
		selectionDialog,
		comment,
		setComment,
		commentLimitReached,
		options,
		addComment,
		history,
		revisions,
		current,
		reviewed,
		previous,
		hunks,
		keptHunks,
		showClean,
		setShowClean,
		historyOpen,
		setHistoryOpen,
		setCompareBefore,
		setCompareAfter,
		left,
		right,
		comparison,
		revising,
		changes: revisionAction(changes, prepareChanges),
		rules,
		justThisRevision,
		setJustThisRevision,
		remember: revisionAction(remember, prepareRemember),
		reviewRule: revisionAction(reviewRule, prepareRuleReview),
		regenerate: revisionAction(regenerate, prepareRegenerate),
		regenerated,
		restore: revisionAction(restore, prepareRestore),
		keep: revisionAction(keep, prepareKeep),
	};
}
