import { safeExceptionTopology } from "../../../lib/safe-log-metadata";
import { kernelSpanContext } from "./gateway-attribution";
import { type KernelEnv, configuredKernelRouteModel } from "./llm";
import { DELEGATION_SYNTHESIS_SYSTEM_PROMPT } from "./delegation-synthesis-prompt";
import type {
	KernelTurnWorkDeps,
	KernelTurnWorkInput,
} from "./turn-work-contracts";

const SYNTHESIS_FALLBACK_BRANCH_CHARS = 800;

function evidenceBackedSynthesisFallback(
	countNotice: string,
	transcriptBlocks: readonly string[],
): string {
	if (transcriptBlocks.length === 0) return countNotice;
	return [
		countNotice,
		"Evidence from delegated branches:",
		...transcriptBlocks.map((block) =>
			block.length > SYNTHESIS_FALLBACK_BRANCH_CHARS
				? `${block.slice(0, SYNTHESIS_FALLBACK_BRANCH_CHARS)}…`
				: block,
		),
	].join("\n\n");
}

export async function projectInboxWakeContent(
	deps: Pick<
		KernelTurnWorkDeps,
		"env" | "readChildRunFinalAssistantMessage" | "readChildRunFullResult"
	>,
	{
		organizationId,
		conversationId,
		runId,
		content,
	}: Pick<
		KernelTurnWorkInput,
		"organizationId" | "conversationId" | "runId" | "content"
	>,
	{
		completedBranches,
		failedCount,
		originalOperatorRequest,
	}: {
		completedBranches: ReadonlyArray<{
			childRunId: string;
			delegatedTediId: string;
		}>;
		failedCount: number;
		originalOperatorRequest: string;
	},
): Promise<string> {
	const completedCount = completedBranches.length;
	const countParts: string[] = [];
	if (completedCount > 0)
		countParts.push(
			`${completedCount} task${completedCount === 1 ? "" : "s"} completed`,
		);
	if (failedCount > 0) countParts.push(`${failedCount} failed`);
	let assistantContent =
		countParts.length > 0
			? `Update from delegated work: ${countParts.join(", ")}.`
			: content;

	// Relay a single successful child's final answer verbatim when available.
	const only = completedBranches[0];
	if (
		completedCount === 1 &&
		failedCount === 0 &&
		deps.readChildRunFinalAssistantMessage &&
		only &&
		typeof only.delegatedTediId === "string" &&
		typeof only.childRunId === "string"
	) {
		try {
			const finalMessage = await deps.readChildRunFinalAssistantMessage({
				tediId: only.delegatedTediId,
				runId: only.childRunId,
				organizationId,
			});
			if (finalMessage) return finalMessage;
		} catch (error) {
			console.warn({
				component: "kernel.turn_work",
				event: "wake_final_message_relay_failed",
				error: safeExceptionTopology(error),
			});
		}
	}

	if (completedCount === 0 || !deps.readChildRunFullResult)
		return assistantContent;

	try {
		const sortedBranches = [...completedBranches].sort((a, b) =>
			a.childRunId.localeCompare(b.childRunId),
		);
		const transcriptBlocks = (
			await Promise.all(
				sortedBranches.map(async (run) => {
					const fullResult = await deps.readChildRunFullResult?.({
						tediId: run.delegatedTediId,
						runId: run.childRunId,
						organizationId,
					});
					return fullResult
						? `=== Worker: ${run.delegatedTediId} (run ${run.childRunId}) ===\n${fullResult}`
						: null;
				}),
			)
		).filter((block): block is string => block !== null);
		if (transcriptBlocks.length === 0) return assistantContent;

		// Keep the child evidence if the model is unavailable or synthesis fails.
		assistantContent = evidenceBackedSynthesisFallback(
			assistantContent,
			transcriptBlocks,
		);
		const gatewayContext = {
			organizationId,
			runId,
			sessionKey: conversationId,
			source: "delegation_synthesis",
		};
		const model = await configuredKernelRouteModel(
			deps.env as unknown as KernelEnv,
			gatewayContext,
		);
		if (!model) return assistantContent;

		const { tracedAi } = await import("../../../lib/traced-ai");
		const workerBlock = transcriptBlocks.join("\n\n");
		const userBlock = originalOperatorRequest
			? `=== Original operator request ===\n${originalOperatorRequest}\n\n${workerBlock}`
			: workerBlock;
		const abortController = new AbortController();
		const timeoutId = setTimeout(() => abortController.abort(), 15_000);
		try {
			const synthResult = await tracedAi.generateText({
				model: model.model,
				maxRetries: 0,
				instructions: DELEGATION_SYNTHESIS_SYSTEM_PROMPT,
				runtimeContext: kernelSpanContext(gatewayContext),
				telemetry: { functionId: "kernel.delegation_synthesis" },
				messages: [{ role: "user", content: userBlock }],
				maxOutputTokens: 1200,
				abortSignal: abortController.signal,
			});
			return synthResult.text?.trim() || assistantContent;
		} finally {
			clearTimeout(timeoutId);
		}
	} catch (error) {
		console.warn({
			component: "kernel.turn_work",
			event: "delegation_synthesis_failed",
			error: safeExceptionTopology(error),
		});
		return assistantContent;
	}
}
