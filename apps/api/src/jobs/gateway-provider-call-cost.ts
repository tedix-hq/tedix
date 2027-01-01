import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import { normalizeBedrockModel } from "@tedix/api-contract/schemas/bedrock-normalization";
import type { GatewayCostExecutionResult } from "@tedix/db/queries/provider-executions";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import { estimateProviderUnitCostMicros } from "@tedix/db/utils/provider-pricing";
import type { AiGatewayLogRow } from "./gateway-log-client";
import {
	decodeGatewayProviderUsage,
	normalizeGatewayTokenUsage,
	reportsNoTokens,
	workersAiVoiceUsageKind,
} from "./gateway-provider-usage";

export {
	lostStreamUsage,
	normalizeGatewayTokenUsage,
	opensLiveVoiceSession,
	pricingUsage,
	workersAiVoiceUsageKind,
} from "./gateway-provider-usage";

export function mapRowToCallCost(
	row: AiGatewayLogRow,
	gatewayId: string,
	priced: {
		execution: GatewayCostExecutionResult | null;
		costUsd: number | null;
		rateVersionId: string | null;
		reason: string | null;
		/** Why a priced call needed a usage substitute (see `pricingUsage`). */
		note?: string | null;
		/** The tokens it was priced with, when the log itself has none. */
		usage?: ReturnType<typeof normalizeGatewayTokenUsage>;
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

	const usage = priced.usage ?? normalizeGatewayTokenUsage(row);
	const inputTokens = usage.inputTokens ?? 0;
	const outputTokens = usage.outputTokens ?? 0;
	const cacheReadTokens = usage.cacheReadTokens ?? 0;
	const cacheWriteTokens = usage.cacheWriteTokens ?? 0;
	const totalTokens =
		(priced.usage ? null : row.usage_metadata?.total_tokens) ??
		inputTokens + outputTokens;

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
