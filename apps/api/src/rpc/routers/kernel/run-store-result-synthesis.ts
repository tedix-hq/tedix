import type { BaseContext } from "../../orpc";
import { readChildRunFullResult } from "./child-run-reads";
import { kernelSpanContext } from "./gateway-attribution";
import { type KernelEnv, configuredKernelRouteModel } from "./llm";
import { DELEGATION_SYNTHESIS_SYSTEM_PROMPT } from "./delegation-synthesis-prompt";
import { errorMessage } from "./runtime-shared";

/** Summarize tool-only evidence with one bounded model call. Fail-soft. */
export async function readAndSynthesizeChildRunResult(
	context: BaseContext,
	input: {
		tediId: string;
		runId: string;
		organizationId: string;
	},
): Promise<string | null> {
	try {
		const fullResult = await readChildRunFullResult(context, input);
		if (!fullResult) return null;
		const gatewayContext = {
			organizationId: input.organizationId,
			runId: input.runId,
			source: "child_run_synthesis",
		};
		const model = await configuredKernelRouteModel(
			context.env as unknown as KernelEnv,
			gatewayContext,
		);
		if (!model) return null;
		const { tracedAi } = await import("../../../lib/traced-ai");
		const abortController = new AbortController();
		const timeoutId = setTimeout(() => abortController.abort(), 15_000);
		try {
			const synthResult = await tracedAi.generateText({
				model: model.model,
				maxRetries: 0,
				instructions: DELEGATION_SYNTHESIS_SYSTEM_PROMPT,
				runtimeContext: kernelSpanContext(gatewayContext),
				telemetry: { functionId: "kernel.child_run_synthesis" },
				messages: [{ role: "user", content: fullResult }],
				maxOutputTokens: 1200,
				abortSignal: abortController.signal,
			});
			return synthResult.text?.trim() || null;
		} finally {
			clearTimeout(timeoutId);
		}
	} catch (error) {
		console.warn("[kernelRuntime] readAndSynthesizeChildRunResult failed", {
			error: errorMessage(error),
			tediId: input.tediId,
			runId: input.runId,
		});
		return null;
	}
}
