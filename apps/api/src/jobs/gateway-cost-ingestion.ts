/**
 * AI Gateway log → tedi_call_costs ingestion job.
 *
 * Cost ledger source of truth is now the Cloudflare AI Gateway Logs REST API,
 * not runtime-side instrumentation. Every 15 minutes this pages the
 * active account gateway(s) forward from a persisted cursor and writes one
 * `tedi_call_costs` row per gateway log row.
 *
 * Includes the `default` gateway even though it currently carries managed
 * AI Search/catalog embeddings. Those rows are real platform cost and must be
 * visible as unattributed rather than disappearing from the ledger.
 *
 * Cost basis:
 *  - `workers-ai` rows: the gateway's own `cost` field is Cloudflare's
 *    authoritative wholesale charge — used as-is.
 *  - Azure OpenAI and AWS Bedrock BYOK: the upstream provider bills the call,
 *    so cost is recomputed from token counts via the
 *    governed event-time rates joined through immutable execution evidence.
 *  - A request the provider rejected with no usage costs zero (Azure bills no
 *    4xx; Workers AI reports its own charge). A stream whose usage the Gateway
 *    lost is priced at its admitted token estimate. Rows still without a price
 *    remain held usage evidence.
 */

import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import {
	AutoRouterExecutionPolicySchema,
	autoRoutedPricingIdentity,
	bedrockDeploymentScope,
	bedrockExecutionRegion,
	normalizeBedrockModel,
	readProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { modelsDevModelIdForApiKey } from "@tedix/api-contract/utils/models-dev";
import {
	azureKeyResource,
	providerKeyId,
} from "@tedix/api-contract/utils/runner-providers";
import { sha256Hex } from "@tedix/worker-kit/crypto";
import type { DbClient } from "@tedix/db/client";
import {
	getGatewayLogIngestionCursor,
	loadKnownGatewayAttributionIds,
	advanceGatewayLogIngestionCursor,
} from "@tedix/db/queries/platform-job-storage";
import {
	getExistingGatewayLogIds,
	insertCallCosts,
	settleGatewayReportedReceiptCosts,
} from "@tedix/db/queries/tedi-usage";
import { WEB_SEARCH_COST_SOURCE } from "@tedix/api-contract/schemas/web-search";
import type { NewTediCallCost } from "@tedix/db/schema/tedis";
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import type { ProviderExecutionAttemptRow } from "@tedix/db/schema/provider-executions";
import { listVoiceProviderUsageByGatewayLogIds } from "@tedix/db/queries/billing/provider-usage";
import { getBillingReservationTokenEstimates } from "@tedix/db/queries/billing/reservations";
import { estimateProviderUnitCostMicros } from "@tedix/db/utils/provider-pricing";
import { createProviderUsagePricer } from "../services/provider-model-pricing";
import { estimateModelsDevCost } from "../services/models-dev-catalog";
import type { FleetAuthorityEnv } from "../lib/fleet-authority";
import {
	callCostAnalyticsEvent,
	type CallCostAnalyticsEvent,
} from "@tedix/api-contract/schemas/call-cost-analytics";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";

const CF_API_BASE = "https://api.cloudflare.com/client/v4";

type GatewayId = string;

/** 50 rows/page is the observed max `per_page` for the Logs API. */
const PER_PAGE = 50;
/** Cap per gateway per tick (2000 rows) so one cron invocation stays bounded. */
const MAX_PAGES_PER_RUN = 40;
/** Bounded first-run backfill window — NOT a full historical backfill. */
const INITIAL_BACKFILL_MS = 24 * 60 * 60 * 1000;

interface GatewayCostIngestionEnv extends FleetAuthorityEnv {
	TEDIX_BILLING_SETTLEMENT_MODE?: string;
	EMAIL?: SendEmail;
	HEALTH_ALERT_EMAIL?: string;
	HEALTH_ALERT_WEBHOOK?: string;
	CF_ACCOUNT_ID: string;
	AI_GATEWAY_LLM_ID: string;
	/** Tedix's own Bedrock account; its rates price organizations' own Bedrock keys. */
	AWS_BEDROCK_ACCOUNT_ID?: string;
	/**
	 * The AI-Gateway-scoped credential (`CLOUDFLARE_AI_GATEWAY_API_TOKEN` in the
	 * secret provider).
	 *
	 * Cloudflare rejects `CF_ANALYTICS_TOKEN` for the AI Gateway REST API (error
	 * 9106 "Authentication failed"). `CF_AI_GATEWAY_TOKEN` is the correct,
	 * least-privilege credential: it is the same token already used for
	 * `cf-aig-authorization` on the inference path, and it works for both the
	 * logs REST API and gateway
	 * inference. It is already declared in `wrangler.jsonc` `secrets.required`
	 * for every environment.
	 */
	CF_AI_GATEWAY_TOKEN: string;
	/** Analytics Engine sink for the call-cost mirror datapoints. */
	D1_REQUESTS?: AnalyticsEngineDataset;
	STRIPE_SECRET_KEY?: string;
	STRIPE_TEST_SECRET_KEY?: string;
	STRIPE_WEBHOOK_SECRET?: string;
	STRIPE_TEST_WEBHOOK_SECRET?: string;
	STRIPE_BILLING_PORTAL_CONFIGURATION_ID?: string;
	STRIPE_TEST_BILLING_PORTAL_CONFIGURATION_ID?: string;
	TEDIX_STRIPE_MODE?: string;
	ENVIRONMENT?: string;
}

export interface AiGatewayLogRow {
	path?: string;
	request_type?: string;
	authentication?: boolean;
	id: string;
	created_at: string;
	provider: string;
	model: string;
	success: boolean;
	cached: boolean;
	cost: number | null;
	tokens_in: number | null;
	tokens_out: number | null;
	usage_metadata?: {
		input_tokens?: number;
		output_tokens?: number;
		input_cached_tokens?: number | null;
		input_cache_creation_tokens?: number | null;
		reasoning_tokens?: number | null;
		output_reasoning_tokens?: number | null;
		total_tokens?: number;
	} | null;
	metadata?: Record<string, unknown> | null;
}

/** Unknown counters stay unknown for pricing; ledger zero placeholders are held. */
function normalizeGatewayTokenUsage(row: AiGatewayLogRow) {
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
function lostStreamUsage(row: AiGatewayLogRow): boolean {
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

interface AiGatewayLogsResponse {
	success: boolean;
	errors?: Array<{ code: number; message: string }>;
	result: AiGatewayLogRow[];
	result_info?: { total_count?: number };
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

export interface GatewayIngestionResult {
	gatewayId: GatewayId;
	ingested: number;
	skipped: number;
	/** Another tick advanced this gateway first; this is not a provider failure. */
	contended?: boolean;
	/**
	 * The fetch error that ended this gateway's page loop, if any.
	 *
	 * Without this, a total failure and a genuinely-quiet tick are the same
	 * observable: `ingested=0 skipped=0`, while `tedi_call_costs` stays empty
	 * and cost reads report zero. The scheduled handler logs this via
	 * console.error (log errors in every environment), so a broken pipeline is
	 * visible in `wrangler tail` instead of hiding behind a zero.
	 */
	failure: string | null;
}

function authHeaders(env: GatewayCostIngestionEnv): HeadersInit {
	return { Authorization: `Bearer ${env.CF_AI_GATEWAY_TOKEN}` };
}

async function fetchLogsPage(
	env: GatewayCostIngestionEnv,
	gatewayId: GatewayId,
	page: number,
	sinceIso: string,
): Promise<AiGatewayLogsResponse> {
	const query = new URLSearchParams({
		page: String(page),
		per_page: String(PER_PAGE),
		order_by: "created_at",
		order_by_direction: "asc",
		filters: JSON.stringify([
			{ key: "created_at", operator: "gt", value: [sinceIso] },
		]),
	});
	const res = await fetch(
		`${CF_API_BASE}/accounts/${env.CF_ACCOUNT_ID}/ai-gateway/gateways/${gatewayId}/logs?${query.toString()}`,
		{ headers: authHeaders(env) },
	);
	const body = (await res.json()) as AiGatewayLogsResponse;
	if (!res.ok || !body.success) {
		const detail = body.errors
			?.map((e) => `${e.code}: ${e.message}`)
			.join("; ");
		throw new Error(
			`AI Gateway logs fetch failed for ${gatewayId} page ${page}: ${detail || res.status}`,
		);
	}
	return body;
}

export function mapRowToCallCost(
	row: AiGatewayLogRow,
	gatewayId: GatewayId,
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
	const nativeVoiceKind =
		nativeAudioPath === "speech" ||
		(row.provider === "workers-ai" && row.model === "@cf/deepgram/aura-1")
			? "voice_tts"
			: nativeAudioPath === "transcriptions" ||
				  (row.provider === "workers-ai" &&
						[
							"@cf/openai/whisper",
							"@cf/deepgram/flux",
							"@cf/deepgram/nova-3",
						].includes(row.model))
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

/**
 * Gateway charges whose log id a call-time receipt already holds. Web search
 * cannot send attribution metadata to the Gateway, so its receipt is written
 * first under the log id and the insert here conflicts; the reported charge is
 * the Gateway's own bill for the search, so it is used as-is.
 */
export function receiptCostsFromConflicts(
	rows: AiGatewayLogRow[],
	insertedLogIds: ReadonlySet<string>,
): { gatewayLogId: string; costUsd: number; success: boolean }[] {
	return rows.flatMap((row) =>
		insertedLogIds.has(row.id) ||
		typeof row.cost !== "number" ||
		!Number.isFinite(row.cost) ||
		row.cost < 0
			? []
			: [{ gatewayLogId: row.id, costUsd: row.cost, success: row.success }],
	);
}

async function settleReceiptCosts(
	db: DbClient,
	gatewayId: GatewayId,
	rows: AiGatewayLogRow[],
	inserted: { gatewayLogId: string }[],
): Promise<void> {
	const receipts = receiptCostsFromConflicts(
		rows,
		new Set(inserted.map((row) => row.gatewayLogId)),
	);
	if (receipts.length === 0) return;
	try {
		await settleGatewayReportedReceiptCosts(db, {
			gatewayId,
			source: WEB_SEARCH_COST_SOURCE,
			receipts,
		});
	} catch (error) {
		// The receipt keeps its unpriced evidence; a later replay may settle it.
		console.warn(
			`[gateway-cost-ingestion] ${gatewayId} receipt cost settlement failed`,
			{ exception: safeExceptionTopology(error) },
		);
	}
}

/**
 * Demote attribution ids that do not exist to NULL.
 *
 * A gateway log's `cf-aig-metadata` is CALLER-SUPPLIED and is not trustworthy as
 * a foreign key, but `tedi_call_costs.org_id` / `.tedi_id` are REAL FKs. One row
 * naming an org or tedi that does not exist — a deleted row, or a synthetic id
 * like `b3b5a1c0-0000-0000-0000-000000000000` — raises
 * `FOREIGN KEY constraint failed`. That aborts the whole BATCHED insert, and
 * because the cursor is only advanced AFTER a successful insert, the next tick
 * re-fetches the same page, hits the same row, and fails identically. The ledger
 * wedges permanently on a single poisoned row.
 *
 * Not hypothetical: ingestion wedged on exactly this at 2026-07-07T10:15Z and
 * wrote ZERO rows for the next 7 days. Org usage, per-tedi cost, and Stripe
 * metering all silently flat-lined — and the `cost-latency-anomaly-watcher`
 * (which diffs the last 24h against a 7d baseline) could never fire, because
 * BOTH windows were empty. A broken watcher is indistinguishable from a quiet
 * one, so nothing surfaced it.
 *
 * Unknown ids are demoted to NULL rather than dropped: the row's tokens and cost
 * are still real and worth recording. NULL attribution is already a first-class
 * state here — `sessionType: "unattributed"` rows carry a NULL org_id.
 *
 * Pure, so the wedge condition is unit-testable without a live D1.
 */
export function demoteUnknownAttribution(
	rows: NewTediCallCost[],
	knownOrgIds: ReadonlySet<string>,
	knownTediIds: ReadonlySet<string>,
): {
	rows: NewTediCallCost[];
	unknownOrgIds: string[];
	unknownTediIds: string[];
} {
	const unknownOrgIds = new Set<string>();
	const unknownTediIds = new Set<string>();

	const sanitized = rows.map((row) => {
		let { orgId, tediId } = row;
		if (orgId && !knownOrgIds.has(orgId)) {
			unknownOrgIds.add(orgId);
			orgId = null;
		}
		if (tediId && !knownTediIds.has(tediId)) {
			unknownTediIds.add(tediId);
			tediId = null;
		}
		const sessionType: NewTediCallCost["sessionType"] = !orgId
			? "unattributed"
			: !tediId &&
				  (row.sessionType === "tedi" || row.sessionType === "tedi_observer")
				? "kernel"
				: row.sessionType;
		return orgId === row.orgId &&
			tediId === row.tediId &&
			sessionType === row.sessionType
			? row
			: { ...row, orgId, tediId, sessionType };
	});

	return {
		rows: sanitized,
		unknownOrgIds: [...unknownOrgIds],
		unknownTediIds: [...unknownTediIds],
	};
}

/** Resolve which of the batch's referenced orgs/tedis actually exist. */
async function loadKnownAttribution(
	db: DbClient,
	rows: NewTediCallCost[],
): Promise<{ orgIds: Set<string>; tediIds: Set<string> }> {
	const orgIds = [
		...new Set(rows.map((r) => r.orgId).filter((v): v is string => !!v)),
	];
	const tediIds = [
		...new Set(rows.map((r) => r.tediId).filter((v): v is string => !!v)),
	];

	const known = await loadKnownGatewayAttributionIds(db, {
		organizationIds: orgIds,
		tediIds,
	});

	return {
		orgIds: new Set(known.organizationIds),
		tediIds: new Set(known.tediIds),
	};
}

async function getCursor(db: DbClient, gatewayId: GatewayId) {
	return getGatewayLogIngestionCursor(db, gatewayId);
}

async function advanceCursor(
	db: DbClient,
	gatewayId: GatewayId,
	expected: { lastLogCreatedAt: string; lastLogId: string } | null,
	lastLogCreatedAt: string,
	lastLogId: string,
): Promise<boolean> {
	return advanceGatewayLogIngestionCursor(db, {
		gatewayId,
		expected,
		lastLogCreatedAt,
		lastLogId,
		updatedAt: new Date().toISOString(),
	});
}

async function ingestGateway(
	db: DbClient,
	env: GatewayCostIngestionEnv,
	gatewayId: GatewayId,
	maxPages: number,
	priceUsage: ReturnType<typeof createProviderUsagePricer>,
	analytics: CallCostAnalyticsEvent[],
): Promise<GatewayIngestionResult> {
	const cursor = await getCursor(db, gatewayId);
	let expectedCursor = cursor
		? { lastLogCreatedAt: cursor.lastLogCreatedAt, lastLogId: cursor.lastLogId }
		: null;
	let sinceIso = cursor?.lastLogCreatedAt ?? "";
	// The provider sorts by created_at only. A saved ID is not a secondary
	// ordering key, and older cursors may already point inside a timestamp tie.
	// Replay that entire millisecond; gateway_log_id makes writes idempotent.
	if (cursor && Number.isFinite(Date.parse(sinceIso))) {
		sinceIso = new Date(Date.parse(sinceIso) - 1).toISOString();
	}
	if (!cursor) {
		sinceIso = new Date(Date.now() - INITIAL_BACKFILL_MS).toISOString();
	}

	let ingested = 0;
	let skipped = 0;
	let closedCreatedAt = cursor?.lastLogCreatedAt ?? sinceIso;
	let closedLogId = cursor?.lastLogId ?? "";
	let pendingLastRow: AiGatewayLogRow | undefined;
	let failure: string | null = null;
	let contended = false;

	const pages: AiGatewayLogsResponse[] = [];
	for (let page = 1; page <= maxPages; page++) {
		let body: AiGatewayLogsResponse;
		try {
			body = await fetchLogsPage(env, gatewayId, page, sinceIso);
		} catch (error) {
			// Surfaced on the result (see GatewayIngestionResult.failure) so a
			// persistent auth/network failure cannot masquerade as "nothing new".
			failure = error instanceof Error ? error.message : String(error);
			console.error(
				`[gateway-cost-ingestion] ${gatewayId} page ${page} fetch FAILED — retaining previously fetched pages`,
				{ exception: safeExceptionTopology(error) },
			);
			break;
		}

		pages.push(body);
		if ((body.result?.length ?? 0) < PER_PAGE) break;
	}
	const executions = await getProviderExecutionsByIds(
		db,
		pages.flatMap((body) =>
			(body.result ?? []).flatMap((row) => {
				if (
					row.model === "typesafe/jev" ||
					["web-search", "ceramic", "exa", "linkup"].includes(row.provider)
				)
					return [];
				const id = decodeAiGatewayAttribution(
					row.metadata?.attribution,
				)?.executionId;
				return id ? [id] : [];
			}),
		),
	);
	const executionMap = new Map(
		executions.map((execution) => [execution.id, execution]),
	);
	const azureKeys = new Map<
		string,
		Awaited<ReturnType<typeof getOrganizationProviders>>
	>();
	for (const [index, body] of pages.entries()) {
		const page = index + 1;
		const rows = body.result ?? [];
		// A short page closes its final timestamp. A full page does not: more
		// rows with that timestamp may be on the following page, in any ID order.
		const lastTimestamp = rows.at(-1)?.created_at;
		const closedWithinPage =
			rows.length < PER_PAGE
				? rows.at(-1)
				: [...rows].reverse().find((row) => row.created_at !== lastTimestamp);
		const previousPageClosed =
			pendingLastRow &&
			(!rows[0] || pendingLastRow.created_at < rows[0].created_at)
				? pendingLastRow
				: undefined;
		const closedRow =
			closedWithinPage &&
			(!previousPageClosed ||
				closedWithinPage.created_at >= previousPageClosed.created_at)
				? closedWithinPage
				: previousPageClosed;
		// Jev has a canonical provider-response receipt keyed by execution ID.
		// Its metadata-only Gateway log is for cost observation, not another
		// tedi_call_costs row: no caller attribution is sent to the Gateway.
		// Keep the original page for cursor advancement and pagination.
		// Native search logs cannot carry run/tedi attribution. The call-time
		// receipt owns usage, even when it has no log id; a time-only match
		// could assign another concurrent search's charge to it.
		const searchRows = rows.filter((row) =>
			["web-search", "ceramic", "exa", "linkup"].includes(row.provider),
		);
		await settleReceiptCosts(db, gatewayId, searchRows, []);
		const searchIds = new Set(searchRows.map((row) => row.id));
		const costRows = rows.filter(
			(row) => row.model !== "typesafe/jev" && !searchIds.has(row.id),
		);
		const reservationEstimates = new Map(
			(
				await getBillingReservationTokenEstimates(
					db,
					costRows.flatMap((row) => {
						if (!lostStreamUsage(row)) return [];
						const id = decodeAiGatewayAttribution(
							row.metadata?.attribution,
						)?.executionId;
						const reservationId = id
							? executionMap.get(id)?.billingReservationId
							: null;
						return reservationId ? [reservationId] : [];
					}),
				)
			).map((estimate) => [estimate.id, estimate]),
		);
		const unpricedVoiceLogIds = costRows.flatMap((row) =>
			row.provider === "workers-ai" &&
			(row.cost === null || !Number.isFinite(row.cost)) &&
			[
				"@cf/deepgram/aura-1",
				"@cf/openai/whisper",
				"@cf/deepgram/flux",
				"@cf/deepgram/nova-3",
			].includes(row.model)
				? [row.id]
				: [],
		);
		const voiceUsageByLogId = new Map<
			string,
			{
				organizationId: string | null;
				tediId: string | null;
				usageKind: "voice_stt" | "voice_tts";
				unit: "seconds" | "characters" | "units";
				quantity: number;
				providerCostMicros: number;
				rateCardVersion: string | null;
			}
		>();
		if (unpricedVoiceLogIds.length > 0) {
			try {
				const settledVoice = await listVoiceProviderUsageByGatewayLogIds(
					db,
					unpricedVoiceLogIds,
				);
				for (const item of settledVoice) {
					if (
						(item.usageKind !== "voice_stt" &&
							item.usageKind !== "voice_tts") ||
						!["seconds", "characters", "units"].includes(item.unit)
					) {
						continue;
					}
					voiceUsageByLogId.set(item.gatewayLogId, {
						organizationId: item.organizationId,
						tediId: item.tediId,
						usageKind: item.usageKind,
						unit: item.unit as "seconds" | "characters" | "units",
						quantity: item.quantity,
						providerCostMicros: item.providerCostMicros,
						rateCardVersion:
							typeof item.metadata.rateCardVersion === "string"
								? item.metadata.rateCardVersion
								: null,
					});
				}
			} catch {
				// Optional voice usage reconciliation must not stall page ingestion.
			}
		}
		const reasoningByLogId = new Map<string, number>();
		const toInsert: NewTediCallCost[] = [];
		for (const row of costRows) {
			const normalizedTokens = normalizeGatewayTokenUsage(row);
			if (normalizedTokens.reasoningTokens !== null) {
				reasoningByLogId.set(row.id, normalizedTokens.reasoningTokens);
			}
			const id = decodeAiGatewayAttribution(
				row.metadata?.attribution,
			)?.executionId;
			const candidate = id ? (executionMap.get(id) ?? null) : null;
			const execution = (await matchesAuthenticatedGatewayExecution(
				row,
				gatewayId,
				env.CF_ACCOUNT_ID,
				candidate,
			))
				? candidate
				: null;
			// Auto Router calls are priced by the model the Gateway routed to.
			const routed =
				execution && row.provider === "workers-ai"
					? autoRoutedPricingIdentity(
							readProviderExecutionIdentity(execution),
							row.model,
						)
					: null;
			const pricing = execution
				? pricingUsage(
						row,
						reservationEstimates.get(execution.billingReservationId ?? ""),
					)
				: null;
			const identity = execution && {
				provider: execution.provider,
				modelId: routed?.modelId ?? execution.requestModel,
				deploymentScope: routed?.deploymentScope ?? execution.deploymentScope,
				occurredAt: row.created_at,
			};
			let usagePrice = identity
				? await priceUsage(identity, pricing!.usage)
				: null;
			const referenceAccount = env.AWS_BEDROCK_ACCOUNT_ID?.trim();
			// An organization's own Bedrock key runs in its AWS account. AWS list
			// prices do not depend on the account, so Tedix's own rate prices it.
			if (
				identity &&
				usagePrice?.reason === "missing_rate" &&
				execution?.provider === "aws-bedrock" &&
				execution.settlementMode === "external" &&
				referenceAccount &&
				referenceAccount !== execution.providerResource
			)
				usagePrice = await priceUsage(
					{
						...identity,
						deploymentScope: bedrockDeploymentScope(
							referenceAccount,
							bedrockExecutionRegion(execution),
							execution.requestModel,
						),
					},
					pricing!.usage,
				);
			// An organization's own Anthropic, OpenAI, Azure or Bedrock key with no
			// governed rate is priced from its own models.dev catalog,
			// else the Gateway's own estimate of the call.
			if (
				identity &&
				usagePrice?.reason === "missing_rate" &&
				execution?.settlementMode === "external" &&
				(execution.provider === "anthropic" ||
					execution.provider === "openai" ||
					execution.provider === "google-ai-studio" ||
					execution.provider === "azure-openai" ||
					execution.provider === "aws-bedrock")
			) {
				const estimate = await (async () => {
					let modelId = execution.requestModel;
					if (execution.provider === "azure-openai") {
						const orgId = execution.organizationId;
						if (!azureKeys.has(orgId)) {
							const providers = await getOrganizationProviders(db, orgId);
							azureKeys.set(orgId, providers);
						}
						const providerId =
							execution.providerKeyId ?? providerKeyId("azure-openai");
						const key = azureKeys.get(orgId)?.[providerId]?.apiKey;
						if (azureKeyResource(key?.endpoint) === execution.providerResource)
							modelId = modelsDevModelIdForApiKey(key, modelId);
					}
					return estimateModelsDevCost(
						db,
						{ providerOrigin: execution.providerOrigin ?? "", modelId },
						pricing!.usage,
					);
				})().catch(() => null);
				const reported =
					typeof row.cost === "number" &&
					Number.isFinite(row.cost) &&
					row.cost >= 0
						? row.cost
						: null;
				if (estimate)
					usagePrice = {
						costUsd: estimate.costUsd,
						costMicros: null,
						rateVersionId: estimate.rateVersionId,
						reason: null,
					};
				else if (reported !== null)
					usagePrice = {
						costUsd: reported,
						costMicros: null,
						rateVersionId: "ai-gateway-reported",
						reason: null,
					};
			}
			const priced = usagePrice
				? { ...usagePrice, note: pricing!.note }
				: {
						costUsd: null,
						rateVersionId: null,
						reason: "unverified_execution",
					};
			toInsert.push(
				mapRowToCallCost(row, gatewayId, {
					...priced,
					execution,
					voiceUsage: voiceUsageByLogId.get(row.id) ?? null,
				}),
			);
		}

		if (toInsert.length > 0) {
			// Never insert a dangling foreign key — see demoteUnknownAttribution.
			const known = await loadKnownAttribution(db, toInsert);
			const {
				rows: safeRows,
				unknownOrgIds,
				unknownTediIds,
			} = demoteUnknownAttribution(toInsert, known.orgIds, known.tediIds);
			if (unknownOrgIds.length || unknownTediIds.length) {
				console.warn(
					`[gateway-cost-ingestion] ${gatewayId} page ${page}: demoted unknown attribution to NULL — orgs=[${unknownOrgIds.join(", ")}] tedis=[${unknownTediIds.join(", ")}]`,
				);
			}

			let inserted: Awaited<ReturnType<typeof insertCallCosts>> = [];
			try {
				inserted = await insertCallCosts(db, safeRows);
			} catch (error) {
				// Backstop: a batched insert is all-or-nothing, so ANY single bad row
				// would otherwise abort the batch, block the cursor, and re-fail on
				// every subsequent tick — forever. Fall back to per-row so the
				// offenders are isolated and dropped while everything else lands and
				// the cursor still advances. The ledger must degrade, never wedge.
				console.warn(
					`[gateway-cost-ingestion] ${gatewayId} page ${page} batch insert failed; retrying row-by-row`,
					{ exception: safeExceptionTopology(error) },
				);
				for (const row of safeRows) {
					try {
						inserted.push(...(await insertCallCosts(db, [row])));
					} catch (rowError) {
						// Counted via (safeRows.length - inserted.length) below.
						console.warn(
							`[gateway-cost-ingestion] ${gatewayId} dropping unwritable row gatewayLogId=${row.gatewayLogId}:`,
							rowError,
						);
					}
				}
			}

			ingested += inserted.length;
			skipped += safeRows.length - inserted.length;
			await settleReceiptCosts(db, gatewayId, costRows, inserted);
			// Only `inserted` rows emit — the same dedupe that makes the D1 write
			// idempotent keeps the Analytics Engine mirror free of replay doubles.
			// The run emits once at the end so its rows merge into few points.
			for (const insertedRow of inserted)
				analytics.push(
					callCostAnalyticsEvent({
						...insertedRow,
						reasoningTokens:
							reasoningByLogId.get(insertedRow.gatewayLogId) ?? null,
					}),
				);

			if (inserted.length === 0) {
				// ON CONFLICT DO NOTHING returns zero when every page row was
				// already written before the cursor advanced. Do not mistake that
				// idempotent replay for a D1 outage. Require exact durable IDs from
				// this gateway; an incomplete or failed read must hold the cursor.
				const pageIds = new Set(safeRows.map((row) => row.gatewayLogId));
				let allDurable = false;
				try {
					const existing = await getExistingGatewayLogIds(db, gatewayId, [
						...pageIds,
					]);
					const durableIds = new Set(existing);
					allDurable = [...pageIds].every((id) => durableIds.has(id));
				} catch (readError) {
					console.error(
						`[gateway-cost-ingestion] ${gatewayId} page ${page} durability read failed:`,
						readError,
					);
				}
				if (!allDurable) {
					failure = `page ${page}: 0/${safeRows.length} rows written and not all page IDs confirmed durable; cursor held for retry`;
					console.error(
						`[gateway-cost-ingestion] ${gatewayId} page ${page}: page durability incomplete — holding cursor at (${closedCreatedAt}, ${closedLogId}) so the page retries next tick`,
					);
					break;
				}
			}
		}

		if (closedRow && closedRow.created_at > closedCreatedAt) {
			const advanced = await advanceCursor(
				db,
				gatewayId,
				expectedCursor,
				closedRow.created_at,
				closedRow.id,
			);
			if (!advanced) {
				// Page offsets came from the old cursor. Another tick now owns the
				// newer offset, so continuing would risk skipping a timestamp tie.
				contended = true;
				break;
			}
			closedCreatedAt = closedRow.created_at;
			closedLogId = closedRow.id;
			expectedCursor = {
				lastLogCreatedAt: closedCreatedAt,
				lastLogId: closedLogId,
			};
		}
		pendingLastRow = rows.at(-1);

		if (rows.length < PER_PAGE) {
			// Caught up — nothing more to page through this tick.
			break;
		}
		if (page === maxPages) {
			// One bounded lookahead distinguishes a closed final-page timestamp
			// from a tie crossing the cap. Never persist that timestamp merely
			// because the page budget ran out.
			try {
				const lookahead = await fetchLogsPage(
					env,
					gatewayId,
					page + 1,
					sinceIso,
				);
				if (lookahead.result?.[0]?.created_at === lastTimestamp) {
					failure = `page ${page}: timestamp tie crosses the page cap; cursor held for retry`;
				} else if (lastTimestamp && lastTimestamp > closedCreatedAt) {
					const advanced = await advanceCursor(
						db,
						gatewayId,
						expectedCursor,
						lastTimestamp,
						rows.at(-1)!.id,
					);
					if (advanced) {
						closedCreatedAt = lastTimestamp;
						closedLogId = rows.at(-1)!.id;
					} else contended = true;
				}
			} catch (error) {
				failure = `page ${page + 1} lookahead failed; cursor held: ${error instanceof Error ? error.message : String(error)}`;
			}
		}
	}

	return { gatewayId, ingested, skipped, failure, contended };
}

/**
 * Ingest new AI Gateway log rows for every active platform gateway, writing
 * one `tedi_call_costs` row per gateway log row and advancing each gateway's
 * cursor. Errors on one gateway do not block the other (each is isolated by
 * `fetchLogsPage`'s own try/catch — a hard failure there just breaks that
 * gateway's page loop for this tick, leaving its cursor unadvanced past the
 * last successfully processed page so the next tick resumes forward).
 */
export async function ingestGatewayLogCosts(
	db: DbClient,
	env: GatewayCostIngestionEnv,
	options?: { maxPagesPerGateway?: number },
): Promise<GatewayIngestionResult[]> {
	const maxPages = options?.maxPagesPerGateway ?? MAX_PAGES_PER_RUN;
	if (
		!Number.isSafeInteger(maxPages) ||
		maxPages < 1 ||
		maxPages > MAX_PAGES_PER_RUN
	)
		throw new Error("Gateway ingestion page budget must be between 1 and 40");
	const configuredGateway = env.AI_GATEWAY_LLM_ID?.trim();
	if (!configuredGateway)
		throw new Error(
			"AI_GATEWAY_LLM_ID is not set — configure the installation's gateway before ingesting costs.",
		);
	// Include platform-unattributed AI Search/catalog spend, without duplicate reads.
	const gatewayIds = [...new Set([configuredGateway, "default"])];
	// Fail LOUD on a missing credential rather than firing 40 pages of doomed
	// requests per gateway and reporting them as an ordinary fetch failure. An
	// unset secret is an operator problem, and it must read like one.
	if (!env.CF_AI_GATEWAY_TOKEN?.trim()) {
		const failure =
			"CF_AI_GATEWAY_TOKEN is not set — the cost ledger CANNOT be written. Set the Worker secret (see wrangler.jsonc secrets.required).";
		console.error(`[gateway-cost-ingestion] ${failure}`);
		return gatewayIds.map((gatewayId) => ({
			gatewayId,
			ingested: 0,
			skipped: 0,
			failure,
		}));
	}

	const results: GatewayIngestionResult[] = [];
	const priceUsage = createProviderUsagePricer(env);
	const analytics: CallCostAnalyticsEvent[] = [];
	try {
		// Sequential, not parallel — keeps D1 write pressure and CF API burst modest.
		for (const gatewayId of gatewayIds) {
			results.push(
				await ingestGateway(
					db,
					env,
					gatewayId,
					maxPages,
					priceUsage,
					analytics,
				),
			);
		}
	} finally {
		emitCallCostDataPoints(env.D1_REQUESTS, analytics);
	}

	return results;
}

export function matchesGatewayExecution(
	row: AiGatewayLogRow,
	gatewayId: string,
	accountId: string,
	execution: ProviderExecutionAttemptRow | null,
): boolean {
	if (
		!execution ||
		execution.gatewayAccountId !== accountId ||
		execution.gatewayId !== gatewayId ||
		execution.provider !== row.provider
	)
		return false;
	const time = Date.parse(row.created_at);
	if (
		!Number.isFinite(time) ||
		time < Date.parse(execution.authorizedAt) ||
		time > Date.parse(execution.sendBefore)
	)
		return false;
	const meta = row.metadata ?? {};
	if (
		meta.orgId !== execution.organizationId ||
		(meta.tediId && meta.tediId !== execution.tediId)
	)
		return false;
	const packed = decodeAiGatewayAttribution(meta.attribution);
	if (
		packed?.executionId !== execution.id ||
		(packed.billingReservationId ?? null) !== execution.billingReservationId ||
		(execution.runId && packed.runId !== execution.runId) ||
		(execution.workItemId && packed.workItemId !== execution.workItemId)
	)
		return false;
	if (execution.provider === "workers-ai")
		return row.model === execution.requestModel;
	const path = row.path?.split("?")[0];
	if (execution.provider === "aws-bedrock") {
		if (!path) return false;
		const region = bedrockExecutionRegion(execution);
		const suffix = path.replace(/^\//, "");
		if (execution.apiKind === "bedrock-messages")
			return (
				normalizeBedrockModel(row.model) === execution.requestModel &&
				suffix === `bedrock-mantle/${region}/anthropic/v1/messages`
			);
		// The Gateway logs its own model name (anthropic/claude-sonnet-4.6), not
		// the inference profile id; the Converse path carries the exact id.
		const expected = `bedrock-runtime/${region}/model/${execution.requestModel}/converse`;
		const canonical = suffix.replace(/%3a/gi, ":");
		return canonical === expected || canonical === `${expected}-stream`;
	}
	// The Gemini API path names the model: v1beta/models/<model>:generateContent.
	if (execution.provider === "google-ai-studio") {
		const expected = `v1beta/models/${execution.requestModel}`;
		const canonical = path?.replace(/^\//, "").replace(/%3a/gi, ":");
		return (
			canonical === `${expected}:generateContent` ||
			canonical === `${expected}:streamGenerateContent`
		);
	}
	if (execution.provider === "anthropic" || execution.provider === "openai")
		return (
			row.model === execution.requestModel &&
			path?.replace(/^\//, "") ===
				(execution.provider === "anthropic" ? "v1/messages" : "responses")
		);
	const expected =
		execution.apiKind === "azure-chat"
			? `${execution.providerResource}/${execution.deployment}/chat/completions`
			: `${execution.providerResource}/openai/v1/responses`;
	return (
		path === expected &&
		(row.model === execution.requestModel ||
			row.model === `openai/${execution.requestModel}`)
	);
}

/** Modern native Auto attribution authenticates its original persisted routing policy.
 * Fixed paths retain their original exact matcher and pricing behavior.
 */
export async function matchesAuthenticatedGatewayExecution(
	row: AiGatewayLogRow,
	gatewayId: string,
	accountId: string,
	execution: ProviderExecutionAttemptRow | null,
): Promise<boolean> {
	if (execution?.requestModel !== "cloudflare/auto")
		return matchesGatewayExecution(row, gatewayId, accountId, execution);
	try {
		execution = structuredClone(execution);
		row = structuredClone(row);
		readProviderExecutionIdentity(execution);
		const policy = AutoRouterExecutionPolicySchema.parse(execution.policy);
		if (
			(await sha256Hex(JSON.stringify(policy))) !== execution.policyHash ||
			execution.provider !== "workers-ai" ||
			execution.transportKind !== "gateway-https" ||
			execution.apiKind !== "workers-ai-chat" ||
			row.path !== "/run" ||
			row.request_type !== "run" ||
			row.authentication !== true ||
			row.model !== row.model.trim() ||
			!Number.isFinite(Date.parse(execution.authorizedAt)) ||
			!Number.isFinite(Date.parse(execution.sendBefore)) ||
			Date.parse(execution.sendBefore) <= Date.parse(execution.authorizedAt) ||
			!/^@cf\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(row.model)
		)
			return false;
		if (
			(policy.routing.allowedProviders !== null &&
				!policy.routing.allowedProviders.includes(row.provider)) ||
			(policy.routing.allowedModels !== null &&
				!policy.routing.allowedModels.includes(row.model))
		)
			return false;
		if (
			policy.finite &&
			(policy.finite.authorizedAt !== execution.authorizedAt ||
				policy.finite.sendBefore !== execution.sendBefore)
		)
			return false;
		// Reuse every original account/gateway/time/packed-origin predicate; only the
		// requested Auto selector differs from the concrete native selected model.
		return matchesGatewayExecution(row, gatewayId, accountId, {
			...execution,
			requestModel: row.model,
		});
	} catch {
		return false;
	}
}
