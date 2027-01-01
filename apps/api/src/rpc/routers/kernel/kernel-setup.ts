import { chatWorkspaceId } from "./conversation-ids";
import { isLocalDemoProject } from "@tedix/auth/local-demo";
import {
	type HomeInventorySnapshot,
	resolveInventorySnapshot,
} from "../../../kernel/inventory-snapshot";
import {
	homeAttachmentContent,
	hydrateHomeHistory,
} from "./attachment-content";
import { assembleHomeContext } from "./context-assembly";
import type { KernelContext } from "./context-types";
import { compactKernelHistory } from "./context-compaction";
import {
	getHistoryTokenLimits,
	historyReplayChars,
	routeAttemptPromptTokens,
	shouldCompactHistory,
} from "./context-compaction-budget";
import { composePersistedCheckpoint } from "./context-compaction-checkpoint";
import {
	DEFAULT_MAX_PROMPT_TOKENS,
	maxPromptTokensForWindow,
	WORKERS_AI_CONTEXT_WINDOW_TOKENS,
} from "./context-prompt-limits";
import { renderHomeInventory } from "./context-render";
import type { KernelExecutionAttempt } from "./gateway-attribution";
import { createKernelHistorySummarizer } from "./history-summarizer";
import { createJevContextRanker } from "./jev-context-ranking";
import type { KernelResult, KernelTurnInput } from "./kernel-types";
import {
	configuredKernelModel,
	configuredKernelPlanningModel,
	kernelServesWorkersAiLane,
} from "./llm";
import type { KernelRouteUsage } from "./route-usage";

/**
 * Default budget for the DEFERRED history fold on the Azure lane. Measured
 * 2026-10-12 (Work 25491c8a) on a 190-message conversation with the
 * per-request override at this value: one fold after the first answers, then
 * every turn replays checkpoint + tail; first token p50 6.0 / p95 8.0 s (not
 * worse than the 5.4-8.4 s baseline), cost per turn -12%. The fold never runs
 * before planning (the two earlier budget attempts that did were reverted).
 */
const HOME_DEFERRED_FOLD_TOKEN_BUDGET = 10_000;

export async function prepareKernelTurn(args: KernelTurnInput) {
	const {
		db,
		env,
		organizationId,
		contextCache,
		descopeUserId,
		canReadWorkItems,
		content: inputContent,
		modelRef,
		modelRefIsDefault,
		requireOwnModel,
		conversationId,
		runId,
		workItemId,
		inferenceSource,
		currentUserMessageId,
		abortSignal,
	} = args;
	const { text: content, images } = homeAttachmentContent(
		inputContent,
		args.attachments,
	);

	const gatewayContext = {
		executionAttempts: [] as KernelExecutionAttempt[],
		organizationId,
		// Member caps follow the person who sent this turn; none for autonomous runs.
		...(descopeUserId ? { userId: descopeUserId } : {}),
		runId,
		workItemId,
		sessionKey: conversationId,
		source: inferenceSource ?? "kernel:route",
	};
	const routeGatewayContext = {
		...gatewayContext,
		// Keep a stable purpose label for live routing attribution.
		source: "kernel:route-plan",
	};
	// Routing also generates direct replies, so an explicit chat pick wins.
	const model =
		modelRef && !modelRefIsDefault && !requireOwnModel
			? await configuredKernelModel(env, { modelRef }, routeGatewayContext)
			: await configuredKernelPlanningModel(
					env,
					routeGatewayContext,
					modelRef,
					requireOwnModel,
				);
	// The selected model is the only inference path for this turn.
	if (!model) {
		console.warn(
			"[kernel] inactive — configured routing model is unavailable",
			{ organizationId },
		);
		return null;
	}

	// Without a configured summarizer, assembly uses an extractive digest.
	const summarizeHistory = requireOwnModel
		? undefined
		: await createKernelHistorySummarizer(env, gatewayContext);
	const candidateRanker = requireOwnModel
		? undefined
		: createJevContextRanker(
				db,
				env,
				gatewayContext,
				abortSignal,
				args.onExecutionAttempts,
				"contextRanking",
				contextCache,
			);
	// Size the selected provider without an outage-driven provider switch.
	const servesWorkersAi = kernelServesWorkersAiLane(model);
	const maxPromptTokens = servesWorkersAi
		? maxPromptTokensForWindow(WORKERS_AI_CONTEXT_WINDOW_TOKENS)
		: DEFAULT_MAX_PROMPT_TOKENS;
	// The conversation's frozen inventory; a snapshot taken on the first pass is
	// reused by later passes of the same turn.
	let inventorySnapshot = args.previousInventorySnapshot ?? null;

	const chatScreen =
		conversationId && chatWorkspaceId(conversationId)
			? import("../../../services/asked-chat-history").then(
					({ readChatScreenHistory }) =>
						readChatScreenHistory(env, { organizationId, conversationId }),
				)
			: undefined;
	chatScreen?.catch(() => undefined);

	// Attachment bodies are inlined after assembly measures the prompt, so
	// report their added size for the routing pass to recheck the budget.
	async function assemblePass(pass: {
		maxPromptTokens: number;
		forceCompaction?: boolean;
		extraPromptChars?: number;
		measuredPromptTokens?: number | null;
	}): Promise<{ context: KernelContext; hydratedChars: number }> {
		const assembled = await assembleHomeContext(db, organizationId, {
			delegationAvailable: !(
				env.TEDIX_LOCAL_DEMO_ENABLED === "true" &&
				isLocalDemoProject(env.DESCOPE_PROJECT_ID)
			),
			descopeUserId,
			...(canReadWorkItems !== undefined ? { canReadWorkItems } : {}),
			conversationId,
			excludeMessageId: currentUserMessageId,
			...(chatScreen ? { chatScreen } : {}),
			operatorMessage: content,
			...(descopeUserId && runId && conversationId
				? {
						readPersonalCalendar: async (
							apps: import("@tedix/db/schema/apps").App[],
						) => {
							const { readPersonalCalendar } =
								await import("./personal-calendar");
							return readPersonalCalendar({
								db,
								env,
								organizationId,
								userId: descopeUserId,
								runId,
								conversationId,
								apps,
							});
						},
					}
				: {}),
			candidateRanker,
			...(args.previousHistoryCheckpoint
				? { previousHistoryCheckpoint: args.previousHistoryCheckpoint }
				: {}),
			...(typeof args.rankingBudgetMs === "number"
				? { rankingBudgetMs: args.rankingBudgetMs }
				: {}),
			maxPromptTokens: pass.maxPromptTokens,
			...(contextCache ? { contextCache } : {}),
			...(summarizeHistory ? { summarizeHistory } : {}),
			...(pass.forceCompaction ? { forceCompaction: true } : {}),
			...(pass.extraPromptChars
				? { extraPromptChars: pass.extraPromptChars }
				: {}),
			...(pass.measuredPromptTokens !== undefined
				? { measuredPromptTokens: pass.measuredPromptTokens }
				: {}),
		});
		// A fold produced this turn (not the replayed persisted one) is handed
		// to the caller to persist, so the next turn starts from it.
		if (
			assembled.historyCheckpoint &&
			assembled.historyCheckpoint !== args.previousHistoryCheckpoint
		)
			args.onHistoryCheckpoint?.(assembled.historyCheckpoint);
		const inventory = await resolveInventorySnapshot(
			inventorySnapshot,
			renderHomeInventory(assembled),
		);
		inventorySnapshot = inventory.snapshot;
		assembled.inventorySnapshot = inventory.snapshot;
		if (inventory.changeNote)
			assembled.inventoryChangeNote = inventory.changeNote;
		if (inventory.taken) args.onInventorySnapshot?.(inventory.snapshot);
		const beforeHydration = historyReplayChars(assembled.history);
		assembled.history = await hydrateHomeHistory(
			assembled.history,
			args.resolveAttachments,
		);
		return {
			context: assembled,
			hydratedChars: Math.max(
				0,
				historyReplayChars(assembled.history) - beforeHydration,
			),
		};
	}

	function prepareDeferredHistoryCompaction(
		context: KernelContext,
		routeUsage: KernelRouteUsage | null | undefined,
	): (() => Promise<void>) | null {
		// Decide from the route call's measured prompt. Run the fold after settle.
		let deferredHistoryCompaction: (() => Promise<void>) | null = null;
		const requestedFoldBudget =
			typeof args.promptTokenBudget === "number" &&
			Number.isFinite(args.promptTokenBudget) &&
			args.promptTokenBudget >= 4_000
				? Math.floor(args.promptTokenBudget)
				: servesWorkersAi
					? null
					: HOME_DEFERRED_FOLD_TOKEN_BUDGET;
		const foldBudget =
			requestedFoldBudget === null
				? null
				: Math.min(requestedFoldBudget, maxPromptTokens);
		const routePromptTokens = routeAttemptPromptTokens(
			routeUsage?.attempts ?? [],
		);
		if (foldBudget && routePromptTokens && context.history.length > 1) {
			const promptChars = routePromptTokens * 4;
			const limits = getHistoryTokenLimits(
				foldBudget,
				Math.max(0, promptChars - historyReplayChars(context.history)),
			);
			if (shouldCompactHistory(promptChars, limits.inputBudgetChars)) {
				const history = context.history;
				const previous = context.historyCheckpoint ?? null;
				deferredHistoryCompaction = async () => {
					const compacted = await compactKernelHistory(history, {
						historyBudgetChars: limits.historyBudgetChars,
						retainTargetChars: limits.retainTargetChars,
						...(summarizeHistory ? { summarize: summarizeHistory } : {}),
					});
					if (!compacted) return;
					const checkpoint = composePersistedCheckpoint(
						previous,
						compacted.checkpoint,
					);
					if (checkpoint) args.onHistoryCheckpoint?.(checkpoint);
				};
			}
		}
		return deferredHistoryCompaction;
	}

	return {
		content,
		images,
		gatewayContext,
		model,
		maxPromptTokens,
		assemblePass,
		prepareDeferredHistoryCompaction,
	};
}

export function buildContextManifest(
	ctx: KernelContext,
	budgetTokens: number,
): KernelResult["contextManifest"] {
	return {
		version: 1,
		// Report the budget this turn was actually assembled against, not the
		// selected model's default — explicit fixed models may use another lane.
		budgetTokens,
		sources: [
			{ name: "speaker", count: ctx.speaker ? 1 : 0 },
			{ name: "tedis", count: ctx.tedis.length },
			{ name: "apps", count: ctx.apps.length },
			{ name: "workflows", count: ctx.workflows.length },
			{ name: "work_items", count: ctx.workItems.length },
			{ name: "facts", count: ctx.facts.length },
			{ name: "rationale", count: ctx.rationale.length },
			{ name: "history", count: ctx.history.length },
		],
		historyCompaction: ctx.historyCheckpoint
			? {
					compactedMessages: ctx.historyCheckpoint.compactedMessages,
					retainedMessages: Math.max(0, ctx.history.length - 1),
					source: ctx.historyCheckpoint.source,
				}
			: null,
		...(ctx.assemblyTimings ? { assembly: ctx.assemblyTimings } : {}),
		// The same trace object assembly recorded into, so a cached read that
		// lands after this manifest is built (the org policy layer) still shows.
		...(ctx.cache ? { cache: ctx.cache } : {}),
	};
}
