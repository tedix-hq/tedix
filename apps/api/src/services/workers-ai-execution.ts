import { WORKERS_AI_KEY_ORIGIN } from "@tedix/api-contract/schemas/provider-execution";
import type { DbQueryClient } from "@tedix/db/query-client";

export function extractAiBindingTokenUsage(outcome: unknown): {
	inputTokens: number;
	outputTokens: number;
	totalTokens: number;
} | null {
	if (!outcome || typeof outcome !== "object") return null;
	const envelope = outcome as { usage?: unknown; result?: unknown };
	const raw =
		envelope.usage && typeof envelope.usage === "object"
			? (envelope.usage as Record<string, unknown>)
			: envelope.result &&
				  typeof envelope.result === "object" &&
				  (envelope.result as { usage?: unknown }).usage &&
				  typeof (envelope.result as { usage?: unknown }).usage === "object"
				? ((envelope.result as { usage: Record<string, unknown> }).usage ??
					null)
				: null;
	if (!raw) return null;
	const input = raw.input_tokens ?? raw.prompt_tokens;
	const output = raw.output_tokens ?? raw.completion_tokens;
	if (
		typeof input !== "number" ||
		!Number.isSafeInteger(input) ||
		input < 0 ||
		typeof output !== "number" ||
		!Number.isSafeInteger(output) ||
		output < 0 ||
		(input === 0 && output === 0)
	) {
		return null;
	}
	const total =
		typeof raw.total_tokens === "number" &&
		Number.isSafeInteger(raw.total_tokens) &&
		raw.total_tokens >= input + output
			? raw.total_tokens
			: input + output;
	return { inputTokens: input, outputTokens: output, totalTokens: total };
}

/** Meter the direct call before sending because no gateway log can recover its usage. */
export async function runOnOwnWorkersAiKey(input: {
	account: string;
	model: string;
	headers: Headers;
	body: string;
	signal?: AbortSignal;
	onDispatch?: () => void;
	db: DbQueryClient;
	env: Parameters<
		typeof import("./provider-key-usage").recordProviderKeyUsage
	>[0]["env"];
	organizationId: string;
	executionId: string;
	estimatedOutputTokens: number;
}): Promise<unknown> {
	const {
		account,
		model,
		headers,
		body,
		signal,
		db,
		env,
		organizationId,
		executionId,
	} = input;
	const { recordProviderKeyUsage, clearProviderKeyUsageEstimate } =
		await import("./provider-key-usage");
	const request = { organizationId, executionId };
	signal?.throwIfAborted();
	const now = new Date();
	const estimate = await recordProviderKeyUsage({
		db,
		env,
		now,
		request: {
			...request,
			inputTokens: new TextEncoder().encode(body).byteLength,
			outputTokens: input.estimatedOutputTokens,
		},
		phase: "estimate",
	});
	if (!estimate.recorded)
		throw new Error("Workers AI usage estimate could not be recorded");
	try {
		signal?.throwIfAborted();
		input.onDispatch?.();
	} catch (error) {
		await clearProviderKeyUsageEstimate(db, request);
		throw error;
	}
	const startedAt = Date.now();
	const response = await fetch(
		`${WORKERS_AI_KEY_ORIGIN}/client/v4/accounts/${encodeURIComponent(account)}/ai/run/${model}`,
		{
			method: "POST",
			headers,
			body,
			signal,
			// A redirect would carry the token elsewhere.
			redirect: "manual",
		},
	);
	if (!response.ok) {
		await response.body?.cancel().catch(() => undefined);
		// Cloudflare denied access before inference. Other failures may have used tokens.
		if (response.status === 401 || response.status === 403) {
			await clearProviderKeyUsageEstimate(db, request);
		}
		throw new Error(`Workers AI account HTTP ${response.status}`);
	}
	const payload = (await response.json()) as { result?: unknown };
	const tokens =
		extractAiBindingTokenUsage(payload.result) ??
		extractAiBindingTokenUsage(payload);
	if (tokens) {
		const actual = await recordProviderKeyUsage({
			db,
			env,
			now,
			request: {
				...request,
				inputTokens: tokens.inputTokens,
				outputTokens: tokens.outputTokens,
				callDurationMs: Date.now() - startedAt,
			},
			phase: "reconcile",
		}).catch(() => ({ recorded: false }));
		if (!actual.recorded) {
			console.error(
				"[workers-ai] Could not reconcile recorded usage estimate",
				request,
			);
			throw new Error("Workers AI usage could not be reconciled");
		}
	}
	return payload.result;
}
