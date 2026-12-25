/**
 * Gemini 3 signs the first tool call of each model reply and answers
 * `400 Function call is missing a thought_signature` when a later request in
 * the same turn returns that call unsigned. Its Chat Completions endpoint
 * carries the signature in `extra_content.google.thought_signature`.
 * https://docs.cloud.google.com/vertex-ai/generative-ai/docs/thought-signatures
 */

/** Google's documented value for a call whose signature is not available. */
const UNAVAILABLE_SIGNATURE = "skip_thought_signature_validator";

/** Google model ids, with or without a provider prefix (`google/gemini-…`). */
export function isGeminiModel(modelId: string): boolean {
	return /(?:^|\/)gemini-/i.test(modelId);
}

/** Generations before 3 do not require signatures. */
function requiresSignatures(modelId: string): boolean {
	return /(?:^|\/)gemini-(?:[3-9]|\d{2})/i.test(modelId);
}

interface SignedToolCall {
	id?: unknown;
	extra_content?: { google?: { thought_signature?: unknown } };
}

const signatureOf = (call: SignedToolCall | null | undefined) => {
	const signature = call?.extra_content?.google?.thought_signature;
	return typeof signature === "string" && signature ? signature : undefined;
};

/** Keep the signatures of one Chat Completions stream chunk by tool call id. */
export function readGeminiToolSignatures(
	chunk: unknown,
	signatures: Map<string, string>,
): void {
	const choices = (
		chunk as {
			choices?: Array<{ delta?: { tool_calls?: SignedToolCall[] } }>;
		} | null
	)?.choices;
	for (const choice of choices ?? [])
		for (const call of choice.delta?.tool_calls ?? []) {
			const signature = signatureOf(call);
			if (signature && typeof call.id === "string")
				signatures.set(call.id, signature);
		}
}

/**
 * Sign the replayed tool calls of a Chat Completions request in place. A call
 * keeps the signature it has or gets the one kept for its id. A first call
 * that still has none, such as one another model made, gets Google's
 * placeholder. Requests for other models are left alone.
 */
export function signGeminiToolCalls(
	body: { messages?: unknown },
	modelId: string,
	signatures?: ReadonlyMap<string, string>,
): void {
	if (!isGeminiModel(modelId) || !Array.isArray(body.messages)) return;
	for (const message of body.messages as Array<{
		tool_calls?: SignedToolCall[];
	} | null>) {
		if (!Array.isArray(message?.tool_calls)) continue;
		for (const [index, call] of message.tool_calls.entries()) {
			if (!call || typeof call !== "object" || signatureOf(call)) continue;
			const signature =
				(typeof call.id === "string" ? signatures?.get(call.id) : undefined) ??
				(index === 0 && requiresSignatures(modelId)
					? UNAVAILABLE_SIGNATURE
					: undefined);
			if (signature)
				call.extra_content = {
					...call.extra_content,
					google: {
						...call.extra_content?.google,
						thought_signature: signature,
					},
				};
		}
	}
}
