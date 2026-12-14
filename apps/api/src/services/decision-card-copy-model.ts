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

/** One bounded rewrite retains the kernel's region, billing and usage checks. */
export async function runDecisionCardCopyModel(
	context: Pick<BaseContext, "env">,
	prompt: string,
	options: {
		orgId: string;
		maxTokens: number;
		timeoutMs: number;
		system: string;
		rewriteInstruction: string;
		validationFeedback?: string;
		onFailure?: (reason: string) => void;
		onModelRef?: (ref: string) => void;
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
		const [selected, { tracedAi }] = await Promise.all([
			selection,
			import("../lib/traced-ai"),
		]);
		if (!selected) {
			options.onFailure?.("model_binding_unavailable");
			return null;
		}
		const remaining = deadline - Date.now();
		if (remaining <= 0) throw new Error("Card copy budget exhausted");
		const rewritten = await tracedAi.generateText({
			maxOutputTokens: options.maxTokens,
			maxRetries: 0,
			instructions: options.system,
			runtimeContext: {
				orgId: options.orgId,
				source,
			},
			model: selected.model,
			prompt: JSON.stringify({
				source: prompt,
				validationFeedback: options.validationFeedback,
				instruction: options.rewriteInstruction,
			}),
			abortSignal: AbortSignal.timeout(remaining),
		});
		if (rewritten.text && selected.modelRef)
			options.onModelRef?.(selected.modelRef);
		return rewritten.text || null;
	} catch {
		options.onFailure?.(
			Date.now() >= deadline ? "model_timeout" : "model_provider_failed",
		);
		return null;
	}
}
