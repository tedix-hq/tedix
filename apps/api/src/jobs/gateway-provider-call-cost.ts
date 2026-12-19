import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import { normalizeBedrockModel } from "@tedix/api-contract/schemas/bedrock-normalization";
import type { ProviderExecutionAttemptRow } from "@tedix/db/schema/provider-executions";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import { estimateProviderUnitCostMicros } from "@tedix/db/utils/provider-pricing";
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

function reportsNoTokens(row: AiGatewayLogRow): boolean {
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

function decodeGatewayProviderUsage(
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

export function mapRowToCallCost(
	row: AiGatewayLogRow,
	gatewayId: string,
	priced: {
		execution: ProviderExecutionAttemptRow | null;
		costUsd: number | null;
		rateVersionId: string | null;
		reason: string | null;
		/** Why a priced call needed a usage substitute (see `pricingUsage`). */
		note?: string | null;
		voiceUsage?: {
			organizationId: string | null;
			tediId: string | null;
			usageKind: "voice_stt" | "voice_tts";
			unit: "seconds" | "characters" | "units";
			quantity: number;
			providerCostMicros: number;
			rateCardVersion: string | null;
		} | null;
	} = {
		execution: null,
		costUsd: null,
		rateVersionId: null,
		reason: "missing_execution",
	},
): NewTediCallCost {
	const metadata = row.metadata ?? {};
	const execution = priced.execution;
	const isWorkersAi = row.provider === "workers-ai";
	const decodedUsage = decodeGatewayProviderUsage(metadata.usage);
	// Non-token voice producers predate token admission. Only native provider/model
	// evidence can select that path; a token caller cannot claim it via metadata.
	const nativeAudioPath =
		row.provider === "azure-openai"
			? /^[a-z0-9-]+\/[^/%]+\/audio\/(speech|transcriptions)(?:\?[^#]*)?$/i.exec(
					row.path ?? "",
				)?.[1]
			: null;
	const nativeVoiceKind = isWorkersAi
		? workersAiVoiceUsageKind(row.model)
		: nativeAudioPath === "speech"
			? "voice_tts"
			: nativeAudioPath === "transcriptions"
				? "voice_stt"
				: null;
	const providerUsage =
		decodedUsage &&
		decodedUsage.kind === nativeVoiceKind &&
		(nativeVoiceKind === "voice_tts"
			? decodedUsage.unit === "characters"
			: ["units", "seconds"].includes(decodedUsage.unit))
			? decodedUsage
			: priced.voiceUsage && priced.voiceUsage.usageKind === nativeVoiceKind
				? {
						kind: priced.voiceUsage.usageKind,
						unit: priced.voiceUsage.unit,
						quantity: priced.voiceUsage.quantity,
					}
				: null;
	const orgId =
		execution?.organizationId ??
		priced.voiceUsage?.organizationId ??
		(nativeVoiceKind &&
		typeof metadata.orgId === "string" &&
		metadata.orgId.trim().length > 0
			? metadata.orgId.trim()
			: null);
	const tediId =
		execution?.tediId ??
		priced.voiceUsage?.tediId ??
		(nativeVoiceKind &&
		typeof metadata.tediId === "string" &&
		metadata.tediId.trim().length > 0
			? metadata.tediId.trim()
			: null);
	const triggerSource =
		execution?.source ??
		(nativeVoiceKind ? nativeVoiceKind.replace("_", "-") : null);
	const attribution = nativeVoiceKind
		? decodeAiGatewayAttribution(metadata.attribution)
		: null;
	const sessionKeyHash =
		nativeVoiceKind && typeof metadata.sessionKeyHash === "string"
			? metadata.sessionKeyHash.trim().slice(0, 200)
			: null;
	const sessionType: "tedi" | "tedi_observer" | "kernel" | "unattributed" =
		tediId
			? execution?.source === "observer"
				? "tedi_observer"
				: "tedi"
			: orgId
				? "kernel"
				: "unattributed";

	const usage = normalizeGatewayTokenUsage(row);
	const inputTokens = usage.inputTokens ?? 0;
	const outputTokens = usage.outputTokens ?? 0;
	const cacheReadTokens = usage.cacheReadTokens ?? 0;
	const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
	const totalTokens =
		row.usage_metadata?.total_tokens ?? inputTokens + outputTokens;

	let estimatedCostUsd: number | null = null;
	let resolvedRateVersionId = priced.rateVersionId;
	let resolvedCostBasis: "gateway_reported" | "governed_estimate" | "unknown" =
		"unknown";
	let costNote = priced.note ?? null;
	let dataQuality: "ok" | "quarantined_no_pricing" | "quarantined_failed" =
		row.success ? "quarantined_no_pricing" : "quarantined_failed";
	if (
		isWorkersAi &&
		typeof row.cost === "number" &&
		Number.isFinite(row.cost) &&
		row.cost >= 0 &&
		Number.isSafeInteger(Math.round(row.cost * 1000000))
	) {
		// Cloudflare's own charge, also for a failed call.
		estimatedCostUsd = row.cost;
		resolvedCostBasis = "gateway_reported";
		dataQuality = "ok";
	} else if (
		isWorkersAi &&
		!row.success &&
		reportsNoTokens(row) &&
		!nativeVoiceKind
	) {
		estimatedCostUsd = 0;
		resolvedCostBasis = "gateway_reported";
		costNote = "provider_rejected_no_usage";
		dataQuality = "ok";
	} else if (nativeVoiceKind && row.success && providerUsage) {
		const settledMicros = priced.voiceUsage?.providerCostMicros;
		const settledCard = priced.voiceUsage?.rateCardVersion ?? null;
		const unitEstimate =
			settledMicros !== undefined && settledCard
				? {
						providerCostMicros: settledMicros,
						rateCardVersion: settledCard,
					}
				: estimateProviderUnitCostMicros({
						provider: row.provider,
						model: row.model,
						usageKind: providerUsage.kind,
						unit: providerUsage.unit,
						quantity: providerUsage.quantity,
					});
		if (unitEstimate.rateCardVersion) {
			estimatedCostUsd = unitEstimate.providerCostMicros / 1_000_000;
			resolvedRateVersionId = unitEstimate.rateCardVersion;
			resolvedCostBasis = "governed_estimate";
			dataQuality = "ok";
		}
	} else if (!isWorkersAi && !providerUsage && priced.costUsd !== null) {
		// A Gateway cache hit never reaches the provider. Preserve admission and
		// governed-rate evidence; the returned token usage remains meterable.
		estimatedCostUsd =
			row.cached && execution && priced.rateVersionId && priced.reason === null
				? 0
				: priced.costUsd;
		resolvedCostBasis = "governed_estimate";
		dataQuality = "ok";
	}

	return {
		id: crypto.randomUUID(),
		tediId,
		orgId,
		gatewayLogId: row.id,
		gatewayId,
		snapshotAt: row.created_at,
		model:
			row.provider === "aws-bedrock"
				? normalizeBedrockModel(row.model)
				: row.model,
		provider: row.provider,
		providerResource:
			row.provider === "aws-bedrock"
				? null
				: (execution?.providerResource ?? null),
		providerBaseUrl: execution?.providerOrigin ?? null,
		deployment: execution?.deployment ?? null,
		runId: execution?.runId ?? attribution?.runId ?? null,
		workItemId: execution?.workItemId ?? attribution?.workItemId ?? null,
		billingReservationId:
			execution?.billingReservationId ??
			attribution?.billingReservationId ??
			null,
		sessionKeyHash,
		sessionType,
		source: triggerSource
			? `ai-gateway-log:${triggerSource}`
			: "ai-gateway-log",
		usageKind: providerUsage?.kind ?? null,
		usageUnit: providerUsage?.unit ?? null,
		usageQuantity: providerUsage?.quantity ?? null,
		inputTokens,
		outputTokens,
		cacheReadTokens,
		cacheWriteTokens,
		totalTokens,
		estimatedCostUsd,
		executionId: execution?.id ?? null,
		embeddedAttribution: execution?.embeddedAttribution ?? null,
		rawReportedCostUsd:
			typeof row.cost === "number" && Number.isFinite(row.cost)
				? row.cost
				: null,
		rateVersionId: resolvedRateVersionId,
		costBasis: estimatedCostUsd === null ? "unknown" : resolvedCostBasis,
		costReason:
			estimatedCostUsd === null
				? isWorkersAi && row.success
					? "invalid_reported_cost"
					: (priced.reason ?? "invalid_reported_cost")
				: priced.rateVersionId?.startsWith("models-dev:")
					? "models_dev_estimate"
					: costNote,
		sessionCount: 1,
		success: row.success,
		cached: row.cached,
		dataQuality,
	};
}
