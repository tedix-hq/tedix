import { isContextOverflowError } from "@tedix/context-core/context-overflow";
import {
	assessStepPressure,
	getHistoryTokenLimits,
} from "./context-compaction-budget";
import { buildContextManifest, type prepareKernelTurn } from "./kernel-setup";
import type { KernelResult, KernelTurnInput } from "./kernel-types";
import {
	decideHomeRoute,
	readHomeRoutePolicy,
	routeDecisionAttachments,
} from "./route-decision";
import { planKernelRoute } from "./route-planner";

type PreparedTurn = NonNullable<Awaited<ReturnType<typeof prepareKernelTurn>>>;

export async function routeKernelTurn(
	args: KernelTurnInput,
	prepared: PreparedTurn,
	initialPass: Awaited<ReturnType<PreparedTurn["assemblePass"]>>,
	contextManifest: KernelResult["contextManifest"],
) {
	const {
		db,
		env,
		organizationId,
		contextCache,
		conversationId,
		onProgress,
		abortSignal,
	} = args;
	const {
		content,
		images,
		gatewayContext,
		model,
		maxPromptTokens,
		assemblePass,
	} = prepared;
	let pass = initialPass;
	let context = pass.context;

	// Acknowledge the turn after context assembly, before the model call.
	try {
		onProgress?.({ stage: "thinking", phase: "planning" });
	} catch {
		// Advisory only — never let a progress sink break the turn.
	}

	// Recheck the full prompt after attachment hydration, using the last step's
	// provider usage when available. Without usage, reload to remeasure if
	// hydration added text. A cancelled turn skips the summarizer call.
	if (!abortSignal?.aborted) {
		const stepPressure = assessStepPressure({
			measuredPromptTokens: context.lastStepPromptTokens ?? null,
			appendedChars: pass.hydratedChars,
			estimatedTotalChars:
				(context.promptCharsEstimate ?? 0) + pass.hydratedChars,
			inputBudgetChars: getHistoryTokenLimits(maxPromptTokens, 0)
				.inputBudgetChars,
		});
		const mustReload =
			stepPressure.action === "compact" ||
			(stepPressure.action === "remeasure" && pass.hydratedChars > 0);
		if (mustReload) {
			console.warn(
				`[kernel] context-budget: per-step re-check says ${stepPressure.action} (${stepPressure.reason}) — reloading before prompting`,
				{
					orgId: organizationId,
					conversationId,
					measuredPromptTokens: stepPressure.measuredPromptTokens,
					projectedPromptTokens: Math.ceil(
						stepPressure.projectedPromptChars / 4,
					),
					hydratedChars: pass.hydratedChars,
					budget: maxPromptTokens,
				},
			);
			pass = await assemblePass({
				maxPromptTokens,
				// A measured verdict of `compact` is an instruction, not a hint: the
				// reloaded pass folds whatever its own estimator would have said.
				...(stepPressure.action === "compact" ? { forceCompaction: true } : {}),
				// Account the bodies hydration will inline again, so the reloaded
				// pass measures the whole request.
				extraPromptChars: pass.hydratedChars,
				measuredPromptTokens: stepPressure.measuredPromptTokens,
			});
			context = pass.context;
			contextManifest = buildContextManifest(context, maxPromptTokens);
		}
	}

	// Whether the single-pass streaming route actually delivered answer
	// deltas. It only emits for partials whose routeKind is answer_in_home, so a
	// decision the post-verdict guard downgraded to answer_in_home (or any
	// non-answer route) reaches the delivery block below with nothing streamed.
	let plannerStreamedAnswer = false;

	const homeRoutePolicy = await readHomeRoutePolicy(
		db,
		organizationId,
		contextCache,
	);
	// Compaction retry reuses the same immutable judgment, never another paid call.
	let routeJudgment: ReturnType<typeof decideHomeRoute> | undefined;
	const roundSteering = (await args.readSteering?.()) ?? [];
	// A signed-in person's follow-up reaches the planner as written, after the
	// message it follows; the steering store fences any other sender's.
	const roundContent = [content, ...roundSteering].join("\n\n");
	const planArgs = {
		onRouteAttempts: args.onRouteAttempts,
		readSteering: args.readSteering,
		...(homeRoutePolicy && homeRoutePolicy.mode !== "off"
			? {
					decisionMode: homeRoutePolicy.mode,
					decisionModel: () =>
						(routeJudgment ??= decideHomeRoute({
							db,
							env,
							gatewayContext,
							content: roundContent,
							context,
							policy: homeRoutePolicy,
							signal: abortSignal,
							attachments: routeDecisionAttachments(
								args.attachments,
								context.history,
							),
							hold: args.holdDecisionWork,
							onExecutionAttempts: args.onExecutionAttempts,
						})),
				}
			: {}),
		onExecutionAttempts: args.onExecutionAttempts,
		images,
		content: roundContent,
		model,
		env,
		organizationId,
		gatewayContext,
		abortSignal,
		// Forward answer deltas from the single streaming route pass directly into
		// the onProgress channel — the streamed deltas are the delivered answer.
		onAnswerDelta: (delta: string) => {
			try {
				plannerStreamedAnswer = true;
				onProgress?.({
					stage: "Answering",
					phase: "generating",
					answerDelta: delta,
				});
			} catch {
				// Advisory only.
			}
		},
	};

	// If the provider still reports an overflow, halve the budget for the one
	// retry. A small cut could leave the prompt over the provider's limit.
	const CONTEXT_OVERFLOW_RETRY_RATIO = 0.5;
	let planned: Awaited<ReturnType<typeof planKernelRoute>>;
	try {
		planned = await planKernelRoute({ ...planArgs, context });
	} catch (error) {
		if (!isContextOverflowError(error)) throw error;
		// The retry keeps the same provider selection.
		const retryBudget = Math.max(
			1,
			Math.floor(maxPromptTokens * CONTEXT_OVERFLOW_RETRY_RATIO),
		);
		console.warn(
			`[kernel] context-budget: provider reported overflow at ${maxPromptTokens} tokens; refolding at ${retryBudget} and retrying once`,
			{ orgId: organizationId, conversationId },
		);
		pass = await assemblePass({
			maxPromptTokens: retryBudget,
			// The estimator was already wrong once this turn: fold, whatever it
			// says about the halved budget.
			forceCompaction: true,
			extraPromptChars: pass.hydratedChars,
		});
		context = pass.context;
		contextManifest = buildContextManifest(context, retryBudget);
		// A second overflow is a real failure, not an estimator miss — it
		// propagates to the caller like any other provider error.
		planned = await planKernelRoute({ ...planArgs, context });
	}

	if (!planned) return null;
	// Split the LLM call's token usage out of the route object: the route flows
	// verbatim into run metadata as `kernelRoute`, while `routeUsage` is threaded
	// into the kernel `bodyExecutionResult.usage`/`cost` by the turn body.
	const {
		usage: routeUsage,
		traceInput,
		hedge: routeHedge,
		...plannedRoute
	} = planned;
	if (routeUsage && gatewayContext.executionAttempts.length) {
		routeUsage.attempts = [
			...gatewayContext.executionAttempts,
			...routeUsage.attempts,
		];
		routeUsage.attemptCount = routeUsage.attempts.length;
	}

	return {
		plannedRoute,
		routeUsage,
		routeHedge,
		traceInput,
		context,
		contextManifest,
		plannerStreamedAnswer,
	};
}
