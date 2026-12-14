import type { SelectedKernelModel } from "../rpc/routers/kernel/llm";
import type { BaseContext } from "../rpc/orpc";

type CopyModelSource = "decision_card_copy" | "deck_curator_rank";

/**
 * Select the configured model route as Providers resolves it: an organization
 * route or own key replaces the platform transport. Caps, residency and the
 * actual payer are still admitted on every call. Null when no route serves
 * it; a broken organization route throws rather than falling back.
 */
export async function selectDecisionCardCopyModel(
	context: Pick<BaseContext, "env">,
	options: { orgId: string; source?: CopyModelSource; model: string },
): Promise<SelectedKernelModel | null> {
	const { configuredKernelModel } = await import("../rpc/routers/kernel/llm");
	return configuredKernelModel(
		context.env,
		{ modelRef: options.model },
		{
			organizationId: options.orgId,
			source: options.source ?? "decision_card_copy",
		},
	);
}

/** One bounded rewrite retains the kernel's region, billing and usage checks. */
export async function runDecisionCardCopyModel(
	context: Pick<BaseContext, "env">,
	prompt: string,
	options: {
		orgId: string;
		source?: CopyModelSource;
		model: string;
		/** A route the caller already selected for this run. */
		selected?: SelectedKernelModel;
		maxTokens: number;
		timeoutMs: number;
		system: string;
		rewriteInstruction: string;
		validationFeedback?: string;
		onFailure?: (reason: string) => void;
	},
): Promise<string | null> {
	const deadline = Date.now() + options.timeoutMs;
	try {
		const [selected, { tracedAi }] = await Promise.all([
			options.selected ?? selectDecisionCardCopyModel(context, options),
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
				source: options.source ?? "decision_card_copy",
			},
			model: selected.model,
			prompt: JSON.stringify({
				source: prompt,
				validationFeedback: options.validationFeedback,
				instruction: options.rewriteInstruction,
			}),
			abortSignal: AbortSignal.timeout(remaining),
		});
		return rewritten.text || null;
	} catch {
		options.onFailure?.(
			Date.now() >= deadline ? "model_timeout" : "model_provider_failed",
		);
		return null;
	}
}
