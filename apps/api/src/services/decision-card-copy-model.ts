import type { SelectedKernelModel } from "../rpc/routers/kernel/llm";
import type { BaseContext } from "../rpc/orpc";

/** Deck ranking retains its configured model so its comparisons stay consistent. */
export async function selectDecisionCardCopyModel(
	context: Pick<BaseContext, "env">,
	options: { orgId: string; source: "deck_curator_rank"; model: string },
): Promise<SelectedKernelModel | null> {
	const { configuredKernelModel } = await import("../rpc/routers/kernel/llm");
	return configuredKernelModel(
		context.env,
		{ modelRef: options.model },
		{
			organizationId: options.orgId,
			source: options.source,
		},
	);
}

export type DecisionCardModelInput = {
	model: string | null;
	promptChars: number;
};

/** One bounded rewrite retains the kernel's region, billing and usage checks. */
export async function runDecisionCardCopyModel(
	context: Pick<BaseContext, "env">,
	sourceText: string,
	options: {
		orgId: string;
		maxTokens: number;
		timeoutMs: number;
		system: string;
		rewriteInstruction?: string;
		validationFeedback?: string;
		onFailure?: (reason: string) => void;
		onModelRef?: (ref: string) => void;
		onModelInput?: (input: DecisionCardModelInput) => void;
	} & (
		| { source?: "decision_card_copy" }
		| {
				source: "deck_curator_rank";
				model: string;
				selected?: SelectedKernelModel;
		  }
	),
): Promise<string | null> {
	const deadline = Date.now() + options.timeoutMs;
	const prompt = JSON.stringify({
		source: sourceText,
		validationFeedback: options.validationFeedback,
		instruction: options.rewriteInstruction,
	});
	let selected: SelectedKernelModel | null = null;
	// Only this call's own abort is a timeout; time spent selecting the model,
	// and provider errors that arrive late, are not.
	let callTimeout: AbortSignal | undefined;
	try {
		const source = options.source ?? "decision_card_copy";
		const selection =
			options.source === "deck_curator_rank"
				? (options.selected ?? selectDecisionCardCopyModel(context, options))
				: import("../rpc/routers/kernel/llm").then(
						({ configuredKernelRouteModel }) =>
							configuredKernelRouteModel(context.env, {
								organizationId: options.orgId,
								source,
							}),
					);
		const [model, { tracedAi }] = await Promise.all([
			selection,
			import("../lib/traced-ai"),
		]);
		selected = model;
		if (!selected) {
			options.onFailure?.("model_binding_unavailable");
			return null;
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			options.onFailure?.("model_timeout:budget");
			return null;
		}
		callTimeout = AbortSignal.timeout(remaining);
		const languageModel = selected.model;
		const abortSignal = callTimeout;
		// Workers AI reasoning models default to maximum effort; card copy
		// needs little, and full effort ran past the face's time budget.
		const lowReasoning = source === "decision_card_copy";
		const generate = (retry: boolean) =>
			tracedAi.generateText({
				// A reasoning model can spend its whole output budget thinking and
				// leave no answer text; the retry gives it more room and low reasoning.
				maxOutputTokens: retry ? options.maxTokens * 2 : options.maxTokens,
				maxRetries: 0,
				instructions: options.system,
				runtimeContext: {
					orgId: options.orgId,
					source,
				},
				model: languageModel,
				prompt,
				abortSignal,
				...(retry || lowReasoning
					? { providerOptions: { workersAi: { reasoningEffort: "low" } } }
					: {}),
			});
		const startedAt = Date.now();
		let rewritten = await generate(false);
		// The retry writes up to twice as many tokens; without twice the first
		// call's time left it can only time out, so report the empty answer.
		if (
			!rewritten.text &&
			deadline - Date.now() >= 2 * (Date.now() - startedAt)
		)
			rewritten = await generate(true);
		if (!rewritten.text) {
			options.onFailure?.("model_response_empty");
			return null;
		}
		if (selected.modelRef) options.onModelRef?.(selected.modelRef);
		return rewritten.text;
	} catch {
		options.onFailure?.(
			callTimeout?.aborted ? "model_timeout" : "model_provider_failed",
		);
		return null;
	} finally {
		options.onModelInput?.({
			model: selected?.modelRef ?? null,
			promptChars: options.system.length + prompt.length,
		});
	}
}
