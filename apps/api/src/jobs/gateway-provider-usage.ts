import {
	WORKERS_AI_STREAMING_STT_MODEL,
	WORKERS_AI_TTS_MODEL,
} from "@tedix/voice/provider-models";
import type { AiGatewayLogRow } from "./gateway-log-client";

const WORKERS_AI_STT_MODELS = new Set([
	"@cf/openai/whisper",
	WORKERS_AI_STREAMING_STT_MODEL,
	"@cf/deepgram/nova-3",
]);

export function workersAiVoiceUsageKind(model: string) {
	if (model === WORKERS_AI_TTS_MODEL) return "voice_tts";
	if (WORKERS_AI_STT_MODELS.has(model)) return "voice_stt";
	return null;
}

/**
 * The request that opens a live voice session. Its log carries no usage: the
 * API watches the session and charges its measured seconds itself.
 */
export function opensLiveVoiceSession(row: AiGatewayLogRow): boolean {
	return (
		row.provider === "azure-openai" &&
		/\/live\/sessions(?:[/?#]|$)/i.test(row.path ?? "")
	);
}

/** Unknown counters stay unknown for pricing; ledger zero placeholders are held. */
export function normalizeGatewayTokenUsage(row: AiGatewayLogRow) {
	const count = (value: number | null | undefined): number | null =>
		typeof value === "number" && Number.isSafeInteger(value) && value >= 0
			? value
			: null;
	// Bedrock, Anthropic, OpenAI and the Gemini API omit unused cache counters.
	const bedrock = [
		"aws-bedrock",
		"anthropic",
		"openai",
		"google-ai-studio",
	].includes(row.provider);
	return {
		inputTokens: count(row.usage_metadata?.input_tokens ?? row.tokens_in),
		outputTokens: count(row.usage_metadata?.output_tokens ?? row.tokens_out),
		cacheReadTokens: count(
			row.usage_metadata?.input_cached_tokens ?? (bedrock ? 0 : null),
		),
		// Workers AI cannot write to the prompt cache.
		cacheWriteTokens: count(
			row.provider === "workers-ai" || bedrock
				? (row.usage_metadata?.input_cache_creation_tokens ?? 0)
				: row.usage_metadata?.input_cache_creation_tokens,
		),
		reasoningTokens: count(
			row.usage_metadata?.reasoning_tokens ??
				row.usage_metadata?.output_reasoning_tokens,
		),
	};
}

export function reportsNoTokens(row: AiGatewayLogRow): boolean {
	return [
		row.tokens_in,
		row.tokens_out,
		row.usage_metadata?.input_tokens,
		row.usage_metadata?.output_tokens,
	].every((value) => !value);
}

/**
 * A provider stream the Gateway logged as a success with no usage. The client
 * stopped reading before the final usage event (a timeout or abort), so the
 * provider still charged for the work it did.
 */
export function lostStreamUsage(row: AiGatewayLogRow): boolean {
	return (
		row.success &&
		!row.cached &&
		row.provider !== "workers-ai" &&
		reportsNoTokens(row)
	);
}

const NO_USAGE = {
	inputTokens: 0,
	outputTokens: 0,
	cacheReadTokens: 0,
	cacheWriteTokens: 0,
	reasoningTokens: 0,
};

/**
 * Token usage to price a call with. A request the provider rejected with no
 * usage is priced at zero tokens; a stream whose usage was lost is priced at
 * the token estimate admitted for it, the most that call could have used.
 */
export function pricingUsage(
	row: AiGatewayLogRow,
	estimate:
		| { estimatedInputTokens: number; estimatedOutputTokens: number }
		| undefined,
): {
	usage: ReturnType<typeof normalizeGatewayTokenUsage>;
	note: string | null;
} {
	if (!row.success && reportsNoTokens(row))
		return { usage: NO_USAGE, note: "provider_rejected_no_usage" };
	if (lostStreamUsage(row) && estimate)
		return {
			usage: {
				...NO_USAGE,
				inputTokens: estimate.estimatedInputTokens,
				outputTokens: estimate.estimatedOutputTokens,
			},
			note: "lost_usage_reservation_estimate",
		};
	return { usage: normalizeGatewayTokenUsage(row), note: null };
}

interface GatewayProviderUsage {
	kind:
		| "voice_stt"
		| "voice_tts"
		| "image_generation"
		| "workstation_compute"
		| "other";
	unit: "seconds" | "characters" | "images" | "compute_seconds" | "units";
	quantity: number;
}

export function decodeGatewayProviderUsage(
	value: unknown,
): GatewayProviderUsage | null {
	if (typeof value !== "string" || value.length === 0) return null;
	try {
		const parsed = JSON.parse(value) as {
			k?: unknown;
			u?: unknown;
			q?: unknown;
		};
		const kinds = new Set([
			"voice_stt",
			"voice_tts",
			"image_generation",
			"workstation_compute",
			"other",
		]);
		const units = new Set([
			"seconds",
			"characters",
			"images",
			"compute_seconds",
			"units",
		]);
		if (
			typeof parsed.k !== "string" ||
			!kinds.has(parsed.k) ||
			typeof parsed.u !== "string" ||
			!units.has(parsed.u) ||
			typeof parsed.q !== "number" ||
			!Number.isSafeInteger(parsed.q) ||
			parsed.q <= 0
		) {
			return null;
		}
		return {
			kind: parsed.k as GatewayProviderUsage["kind"],
			unit: parsed.u as GatewayProviderUsage["unit"],
			quantity: parsed.q,
		};
	} catch {
		return null;
	}
}
