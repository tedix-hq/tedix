import { compactKernelHistory } from "./context-compaction";
import {
	assessStepPressure,
	COMPACTION_TARGET_RATIO,
	getHistoryTokenLimits,
	historyReplayChars,
	MAX_RETAINED_HISTORY_CHARS,
	shouldCompactHistory,
} from "./context-compaction-budget";
import { composePersistedCheckpoint } from "./context-compaction-checkpoint";
import type { ConversationHistoryRead } from "./context-history";
import { SYSTEM_PROMPT_RESERVE_CHARS } from "./context-prompt-limits";
import { renderHomeContextPrompt } from "./context-render";
import type {
	AssembleHomeContextOptions,
	KernelContext,
} from "./context-types";

/**
 * How many times one assembly pass will fold before falling through to the
 * destructive truncation ladder. Re-checking after every fold is the point — a
 * single fold can leave the prompt over the trigger — but the walk must
 * terminate, and each fold costs a summarizer call.
 */
const MAX_COMPACTION_FOLDS = 3;

export async function applyHomeContextBudget(
	draftCtx: KernelContext,
	maxPromptTokens: number,
	extraPromptChars: number,
	operatorMessage: string | undefined,
	historyRead: ConversationHistoryRead,
	opts: AssembleHomeContextOptions | undefined,
): Promise<KernelContext> {
	// ── Token-budget guard ────────────────────────────────────────────────────
	// Assemble a draft context, render it, then check whether we are over the
	// token budget.  If so, first compact the transcript (oldest turns fold into
	// a checkpoint; the canonical ledger is untouched), then trim the
	// lowest-priority sections (history → facts → rationale) and re-render until
	// we are under budget.  Each trimming step
	// emits a structured warning so the caller / telemetry pipeline can see what
	// was dropped.  Under-budget assemblies are returned unchanged.
	//
	// Priority order (highest → lowest):
	//   speaker, tedis, apps, workItems  — static org knowledge; never trimmed
	//   rationale                         — medium priority
	//   facts                             — medium priority
	//   history                           — lowest priority (trimmed first)
	// Measured pressure, not a proxy: account for everything the planner actually
	// sends, so the compaction trigger fires against the real prompt.
	//   - the SYSTEM_PROMPT reserve for every planner call,
	//   - the rendered context block,
	//   - the history the planner fences into <conversation_history>,
	//   - this turn's operator message.
	// Only the SYSTEM_PROMPT term is a reserve; the rest are exact lengths.
	function historyChars(ctx: KernelContext): number {
		return historyReplayChars(ctx.history);
	}
	function estimateContextChars(ctx: KernelContext): number {
		return (
			SYSTEM_PROMPT_RESERVE_CHARS +
			renderHomeContextPrompt(ctx).length +
			historyChars(ctx) +
			(operatorMessage?.length ?? 0) +
			extraPromptChars
		);
	}

	const totalChars = estimateContextChars(draftCtx);
	const estimatedTokens = Math.ceil(totalChars / 4);

	// ── Step 0: compaction ────────────────────────────────────────────────────
	// Before anything is discarded, fold the oldest turns into a checkpoint. This
	// fires at COMPACTION_TRIGGER_RATIO of the budget — ahead of the hard
	// boundary, so the turn is compacted rather than cornered. `history` here is
	// the replay projection; the canonical D1 ledger is untouched and the UI still
	// pages back through every turn.
	// Non-history chars = everything measured except the transcript: the
	// SYSTEM_PROMPT reserve, the rendered context block, and the operator message.
	const { inputBudgetChars, historyBudgetChars, retainTargetChars } =
		getHistoryTokenLimits(maxPromptTokens, totalChars - historyChars(draftCtx));

	// Per-step pressure. The estimator above is char/4 over the rows this pass
	// read; it does not know what the provider actually charged for the last
	// persisted step. Project the next request from that measured number plus the
	// chars appended since, and let the same trigger decide. The projection is a
	// max, so this arm can only make compaction fire earlier — never later.
	const measuredPromptTokens =
		opts?.measuredPromptTokens !== undefined
			? opts.measuredPromptTokens
			: historyRead.lastStepPromptTokens;
	const stepPressure = assessStepPressure({
		measuredPromptTokens,
		// Everything this pass adds on top of the measured step: the assistant
		// answer that step produced and every row persisted after it are already
		// in `history`, so the honest increment is the chars the caller told us it
		// will append (hydrated attachment bodies) plus this turn's operator
		// message. Under-counting here is safe — the estimator term is the floor.
		appendedChars: extraPromptChars + (operatorMessage?.length ?? 0),
		estimatedTotalChars: totalChars,
		inputBudgetChars,
	});

	// Re-check after every fold, not once. A single fold can leave the prompt
	// still over the trigger (a huge retained tail, or a context block that grew
	// since the last pass); folding again is strictly better than the truncation
	// ladder below, whose first rung erases the transcript outright.
	let workingCtx = draftCtx;
	let workingChars = totalChars;
	// The measured projection buys exactly one fold; every further fold must be
	// justified by this pass's own re-measurement of the folded prompt.
	let measuredFoldPending = stepPressure.action === "compact";
	let forcedFoldPending = opts?.forceCompaction ?? false;
	for (let fold = 0; fold < MAX_COMPACTION_FOLDS; fold += 1) {
		// Fold long transcripts even when the provider window has room. A
		// second fold under this target cannot shorten the newest turn.
		const oversizedHistory =
			fold === 0 && historyChars(draftCtx) > MAX_RETAINED_HISTORY_CHARS;
		const mustCompact =
			forcedFoldPending ||
			measuredFoldPending ||
			oversizedHistory ||
			shouldCompactHistory(workingChars, inputBudgetChars);
		if (!mustCompact || workingCtx.history.length <= 1) break;

		const compacted = await compactKernelHistory(workingCtx.history, {
			historyBudgetChars,
			retainTargetChars: oversizedHistory
				? Math.min(
						retainTargetChars,
						MAX_RETAINED_HISTORY_CHARS * COMPACTION_TARGET_RATIO,
					)
				: retainTargetChars,
			...(opts?.summarizeHistory ? { summarize: opts.summarizeHistory } : {}),
		});
		if (!compacted) break;
		const checkpoint = composePersistedCheckpoint(
			workingCtx.historyCheckpoint,
			compacted.checkpoint,
		);
		if (!checkpoint) break;

		workingCtx = {
			...workingCtx,
			history: compacted.replay,
			historyCheckpoint: checkpoint,
		};
		workingChars = estimateContextChars(workingCtx);
		console.warn({
			component: "kernel.context",
			event: "history_compacted",
			compactedMessages: checkpoint.compactedMessages,
			retainedTurns: compacted.replay.length - 1,
			estimatedTokens,
			budget: maxPromptTokens,
			boundaryIndex: checkpoint.boundaryIndex,
			source: checkpoint.source,
			fold: fold + 1,
			measuredPromptTokens: stepPressure.measuredPromptTokens,
			stepPressure: stepPressure.reason,
		});
		measuredFoldPending = false;
		forcedFoldPending = false;
	}

	// Publish what this pass measured so the caller can re-check after it appends
	// to the prompt (hydrated attachments) without re-reading the ledger.
	function published(ctx: KernelContext): KernelContext {
		return {
			...ctx,
			lastStepPromptTokens: measuredPromptTokens,
			promptCharsEstimate: estimateContextChars(ctx),
			stepPressure,
		};
	}

	if (Math.ceil(workingChars / 4) <= maxPromptTokens) {
		return published(workingCtx);
	}

	// Over budget even after compaction — truncate lowest-priority sections first.
	const trimmedCtx = { ...workingCtx };
	const charBudget = maxPromptTokens * 4;

	// Step 1: Drop history entirely. Last resort: reached only when the compacted
	// history (or a history too short to compact) still does not fit.
	if (trimmedCtx.history.length > 0) {
		const droppedCount = trimmedCtx.history.length;
		trimmedCtx.history = [];
		delete trimmedCtx.historyCheckpoint;
		const newChars = estimateContextChars(trimmedCtx);
		console.warn({
			component: "kernel.context",
			event: "history_dropped",
			droppedCount,
			savedChars: workingChars - newChars,
			estimatedTokens,
			budget: maxPromptTokens,
		});
		if (newChars <= charBudget) {
			return published(trimmedCtx);
		}
	}

	// Step 2: Halve facts until under budget or exhausted.
	while (trimmedCtx.facts.length > 0) {
		const before = estimateContextChars(trimmedCtx);
		if (before <= charBudget) break;
		const prevCount = trimmedCtx.facts.length;
		trimmedCtx.facts = trimmedCtx.facts.slice(
			0,
			Math.max(0, Math.floor(prevCount / 2)),
		);
		const after = estimateContextChars(trimmedCtx);
		console.warn({
			component: "kernel.context",
			event: "facts_trimmed",
			previousCount: prevCount,
			remainingCount: trimmedCtx.facts.length,
			savedChars: before - after,
			budget: maxPromptTokens,
		});
		if (trimmedCtx.facts.length === 0) break;
	}

	// Step 3: Halve rationale until under budget or exhausted.
	while (trimmedCtx.rationale.length > 0) {
		const before = estimateContextChars(trimmedCtx);
		if (before <= charBudget) break;
		const prevCount = trimmedCtx.rationale.length;
		trimmedCtx.rationale = trimmedCtx.rationale.slice(
			0,
			Math.max(0, Math.floor(prevCount / 2)),
		);
		const after = estimateContextChars(trimmedCtx);
		console.warn({
			component: "kernel.context",
			event: "rationale_trimmed",
			previousCount: prevCount,
			remainingCount: trimmedCtx.rationale.length,
			savedChars: before - after,
			budget: maxPromptTokens,
		});
		if (trimmedCtx.rationale.length === 0) break;
	}

	// If still over budget (extremely unusual — e.g. tedis/apps alone exceed the
	// window), log but return the best-effort context rather than throwing.
	const finalChars = estimateContextChars(trimmedCtx);
	if (finalChars > charBudget) {
		console.warn({
			component: "kernel.context",
			event: "budget_exceeded_after_trim",
			finalTokens: Math.ceil(finalChars / 4),
			budget: maxPromptTokens,
		});
	}

	return published(trimmedCtx);
}
