import { exceptionTopology } from "@tedix/worker-kit/exception-topology";
import {
	BILLING_POLICY_DENIED_STOP_REASON,
	billingPolicyDenialCode,
} from "../billing-policy-denial.js";
import type { CompileBrainDigestOptions } from "./brain-digest-types.js";

const MAX_DIGEST_TOKENS = 3000;
/**
 * Inference deadline for the digest distill call. Successful production
 * compiles of ~20 facts take ~8 s on the observer deployment, so the former
 * 10 s deadline failed whenever the provider ran slightly slower.
 */
const BRAIN_DIGEST_INFERENCE_TIMEOUT_MS = 45_000;

const DIGEST_SYSTEM_PROMPT = `You compile a tedi's knowledge base into a concise reference digest.

## Output Format
Return a structured markdown summary organized by domain. Use bullet points. Be specific — include names, versions, thresholds, URLs, config values.

## Rules
1. Preserve ALL specific facts — names, numbers, URLs, tool names, config values
2. Group by domain, with the most important/confident facts first
3. Merge redundant facts — if two facts say the same thing, keep the more specific one
4. Keep total length under ${MAX_DIGEST_TOKENS} tokens (~2500 words)
5. Use "## Knowledge Digest" as the top-level heading
6. Each domain gets a "### {domain}" sub-heading
7. Do NOT add opinions, inferences, or facts not present in the input
8. Do NOT use emojis

Return ONLY the markdown.`;

export async function llmDigest(
	factSections: string,
	factCount: number,
	options: CompileBrainDigestOptions,
): Promise<string | null> {
	const controller = new AbortController();
	const signal = options.signal
		? AbortSignal.any([options.signal, controller.signal])
		: controller.signal;
	let timeout: ReturnType<typeof setTimeout> | undefined;
	let timedOut = false;
	const startedAt = Date.now();
	try {
		signal.throwIfAborted();
		const response = await Promise.race([
			options.llm.chat({
				model: options.model,
				messages: [
					{ role: "system", content: DIGEST_SYSTEM_PROMPT },
					{
						role: "user",
						content: `Compile this knowledge base (${factCount} facts) into a reference digest:\n\n${factSections}`,
					},
				],
				temperature: 0.1,
				maxCompletionTokens: 4000,
				// The digest is markdown; JSON mode makes the model wrap it in an object.
				responseFormatJson: false,
				signal,
			}),
			new Promise<never>((_, reject) => {
				timeout = setTimeout(() => {
					timedOut = true;
					controller.abort();
					reject(new Error("Brain digest inference timed out"));
				}, BRAIN_DIGEST_INFERENCE_TIMEOUT_MS);
			}),
		]);
		const content = response.content;
		if (!content || content.length < 50) return null;
		return content;
	} catch (err) {
		const billingCode = billingPolicyDenialCode(err);
		if (billingCode) {
			// Credits are used up, not a provider outage: the caller defers the
			// digest and keeps the prior one, so this is a single warning.
			console.warn("[brain-bridge] Brain digest refused by billing", {
				model: options.model,
				reason: BILLING_POLICY_DENIED_STOP_REASON,
				billingCode,
				elapsedMs: Date.now() - startedAt,
			});
			throw err;
		}
		console.error("[brain-bridge] Brain digest LLM error", {
			model: options.model,
			reason: timedOut
				? "timeout"
				: options.signal?.aborted
					? "aborted"
					: "provider",
			status: providerStatus(err),
			errorName: err instanceof Error ? err.name.slice(0, 64) : typeof err,
			elapsedMs: Date.now() - startedAt,
			exception: exceptionTopology(err),
		});
		return null;
	} finally {
		if (timeout) clearTimeout(timeout);
	}
}

/** HTTP status of a provider failure, read from a `status` field or the transport's message prefix. */
function providerStatus(err: unknown): number | undefined {
	if (typeof err !== "object" || err === null) return undefined;
	const status = (err as { status?: unknown }).status;
	if (typeof status === "number") return status;
	const message = (err as { message?: unknown }).message;
	const match =
		typeof message === "string" ? /: ([1-5]\d\d)\b/.exec(message) : null;
	return match ? Number(match[1]) : undefined;
}
