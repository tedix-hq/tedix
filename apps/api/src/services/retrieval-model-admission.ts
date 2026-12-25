import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import {
	ProviderExecutionIdentitySchema,
	WORKERS_AI_KEY_ORIGIN,
	WORKERS_AI_ORGANIZATION_KEY_ACCOUNT,
} from "@tedix/api-contract/schemas/provider-execution";
import type { DbClient } from "@tedix/db/client";
import { getProviderExecutionsByIds } from "@tedix/db/queries/provider-executions";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import {
	applyKernelProviderCredential,
	kernelRegionalExecution,
} from "../rpc/routers/kernel/billing-execution";
import { reserveKernelBilling } from "../rpc/routers/kernel/billing-reservation";
import { createProviderUsagePricer } from "./provider-model-pricing";
import { recordProviderKeyUsage } from "./provider-key-usage";
import { walletRpc } from "../lib/wallet-rpc";
import { releaseInferenceReservation } from "./workspace-inference-admission";

/**
 * The tenant retrieval calls that send content to a model. The platform
 * public docs index (apps/docs) is Tedix's own and is not admitted here.
 */
export type RetrievalSurface =
	| "content_index"
	| "content_search"
	| "cms_ai_search_index"
	| "cms_ai_search_query"
	| "memory_rerank"
	| "agent_memory_index";

export type RetrievalAdmissionEnv = Parameters<typeof reserveKernelBilling>[0] &
	Parameters<typeof createProviderUsagePricer>[0] & {
		AI_GATEWAY_ACCOUNT_ID?: string;
		D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
	};

/** One admitted retrieval call: who pays, and the receipt its usage settles. */
export interface RetrievalAdmission {
	organizationId: string;
	surface: RetrievalSurface;
	model: string;
	payer: "tedix" | "tenant";
	executionId: string | null;
	billingReservationId: string | null;
	/** The organization's own Workers AI account and token, when it pays. */
	ownKey: { accountId: string; headers: Headers } | null;
}

export class RetrievalAdmissionError extends Error {
	readonly providerRequestSent = false;
	constructor(
		readonly code: "TEDIX_ACCOUNT_ROUTE_ONLY" | "MODEL_ACCOUNT_UNAVAILABLE",
		message: string,
	) {
		super(`${code}: ${message}`);
		this.name = "RetrievalAdmissionError";
	}
}

/** A conservative token estimate for text a retrieval model reads. */
export function retrievalTokenEstimate(characters: number): number {
	return Math.min(2_000_000, Math.max(1, Math.ceil(characters / 3)));
}

/**
 * Admit one tenant embedding, search or rerank call before it is sent, on the
 * same inference admission as chat: the organization's Providers pick the
 * route (an own Workers AI key or Tedix's account), its data residency is
 * checked on that final route, its caps and credits are reserved, and the
 * execution is recorded against the organization that pays. Workers AI has
 * no verified EU route, so an EU-only organization is refused before any
 * content leaves.
 *
 * `tedixAccountOnly` marks calls Cloudflare AI Search makes inside Tedix's own
 * account: they cannot use an organization's key, so admission keeps them on
 * Tedix's account and credits (refused when Tedix credits are off). A route
 * that still comes back on an own key is refused rather than billed to the
 * wrong party.
 */
export async function admitRetrievalCall(
	env: RetrievalAdmissionEnv,
	input: {
		organizationId: string;
		surface: RetrievalSurface;
		model: string;
		inputTokens: number;
		/** Tokens the model is expected to write; defaults to one. */
		outputTokens?: number;
		tedixAccountOnly: boolean;
		tedixTransportAvailable?: boolean;
	},
): Promise<RetrievalAdmission> {
	// Without Tedix's account only an own key can run the call: it names a
	// placeholder that admission replaces with the key's account, or refuses.
	const gatewayAccountId =
		(input.tedixTransportAvailable !== false &&
			env.AI_GATEWAY_ACCOUNT_ID?.trim()) ||
		(input.tedixAccountOnly ? null : WORKERS_AI_ORGANIZATION_KEY_ACCOUNT);
	if (!gatewayAccountId)
		throw new RetrievalAdmissionError(
			"MODEL_ACCOUNT_UNAVAILABLE",
			"Tedix's Workers AI account is not configured, so this call cannot be attributed. No model request was sent.",
		);
	const admitted = await reserveKernelBilling(env, {
		context: { organizationId: input.organizationId, source: input.surface },
		source: "system",
		execution: ProviderExecutionIdentitySchema.parse({
			provider: "workers-ai",
			requestModel: input.model,
			gatewayAccountId,
			gatewayId: null,
			transportKind: "workers-ai-binding",
			apiKind: "workers-ai-chat",
			providerResource: null,
			providerOrigin: null,
			deployment: null,
		}),
		body: null,
		tokenEstimates: {
			input: Math.max(1, input.inputTokens),
			output: Math.max(1, input.outputTokens ?? 1),
		},
		tedixAccountOnly: input.tedixAccountOnly,
	});
	const routed = kernelRegionalExecution(admitted);
	const admission: RetrievalAdmission = {
		organizationId: input.organizationId,
		surface: input.surface,
		model: input.model,
		payer: "tedix",
		executionId: admitted.executionId ?? null,
		billingReservationId: admitted.billingReservationId ?? null,
		ownKey: null,
	};
	if (!routed) return admission;
	// Admission moved the call to the organization's own Workers AI key.
	const headers = new Headers({ "content-type": "application/json" });
	if (
		routed.provider !== "workers-ai" ||
		routed.transportKind !== "direct-https" ||
		routed.providerOrigin !== WORKERS_AI_KEY_ORIGIN ||
		!routed.providerResource ||
		!applyKernelProviderCredential(admitted, headers)
	)
		throw new RetrievalAdmissionError(
			"TEDIX_ACCOUNT_ROUTE_ONLY",
			"This organization's Providers route this model somewhere Tedix cannot send a retrieval call. No model request was sent.",
		);
	if (input.tedixAccountOnly)
		throw new RetrievalAdmissionError(
			"TEDIX_ACCOUNT_ROUTE_ONLY",
			"Search runs only on Tedix's Cloudflare account, but admission routed it to this organization's own key. No model request was sent.",
		);
	return {
		...admission,
		payer: "tenant",
		billingReservationId: null,
		ownKey: { accountId: routed.providerResource, headers },
	};
}

/** Run a Workers AI model on the organization's own account, with its token. */
export async function runOwnKeyWorkersAi<T>(
	admission: RetrievalAdmission,
	body: unknown,
	signal?: AbortSignal,
): Promise<T> {
	if (!admission.ownKey) throw new Error("No own-key route was admitted");
	const timeout = AbortSignal.timeout(10_000);
	const response = await fetch(
		`${WORKERS_AI_KEY_ORIGIN}/client/v4/accounts/${admission.ownKey.accountId}/ai/run/${admission.model}`,
		{
			method: "POST",
			headers: admission.ownKey.headers,
			body: JSON.stringify(body),
			signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
		},
	);
	if (!response.ok)
		throw new Error(`Workers AI returned HTTP ${response.status}`);
	const payload = (await response.json()) as { result?: T };
	if (payload.result === undefined)
		throw new Error("Workers AI returned no result");
	return payload.result;
}

/**
 * Record what an admitted retrieval call used, on the organization that paid.
 * Tedix-paid calls write one cost row keyed by the execution, priced at
 * Tedix's Workers AI rate, so billing settles the reserved credits; an own
 * key's usage goes on its Providers spend. A call that was never sent returns
 * its reserved credits. Pass `inputTokens: null` when the provider does not
 * report a measurable amount (native files AI Search reads with OCR): the row
 * is kept for attribution and held as unpriced.
 */
export async function recordRetrievalUsage(
	db: DbClient,
	env: RetrievalAdmissionEnv & Parameters<typeof walletRpc>[0],
	admission: RetrievalAdmission,
	usage: {
		sent: boolean;
		inputTokens: number | null;
		outputTokens?: number;
		callDurationMs?: number;
	},
): Promise<void> {
	if (!admission.executionId) return;
	// Only an execution admission recorded for this organization and model
	// gets a cost row; a forged or foreign receipt writes nothing.
	const [execution] = await getProviderExecutionsByIds(db, [
		admission.executionId,
	]);
	if (
		!execution ||
		execution.organizationId !== admission.organizationId ||
		execution.provider !== "workers-ai" ||
		execution.requestModel !== admission.model ||
		(admission.payer === "tedix" &&
			(execution.billingReservationId ?? null) !==
				admission.billingReservationId)
	)
		return;
	if (!usage.sent) {
		if (admission.billingReservationId)
			await releaseInferenceReservation({
				wallet: walletRpc(env),
				request: {
					organizationId: admission.organizationId,
					reservationId: admission.billingReservationId,
					reason: "provider_request_not_sent",
				},
			});
		return;
	}
	if (admission.payer === "tenant") {
		await recordProviderKeyUsage({
			db,
			env,
			request: {
				organizationId: admission.organizationId,
				executionId: admission.executionId,
				inputTokens: usage.inputTokens ?? 0,
				outputTokens: usage.outputTokens ?? 0,
				callDurationMs: usage.callDurationMs,
			},
		});
		return;
	}
	const occurredAt = new Date().toISOString();
	const referenceAccount = env.AI_GATEWAY_ACCOUNT_ID?.trim();
	const tokens = {
		inputTokens: usage.inputTokens ?? 0,
		outputTokens: usage.outputTokens ?? 0,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
	};
	const price =
		usage.inputTokens !== null && referenceAccount
			? await createProviderUsagePricer(env)(
					{
						provider: "workers-ai",
						modelId: admission.model,
						deploymentScope: JSON.stringify(["workers-ai", referenceAccount]),
						occurredAt,
					},
					tokens,
				)
			: {
					costUsd: null,
					rateVersionId: null,
					reason:
						usage.inputTokens === null
							? "provider_usage_not_reported"
							: "missing_rate",
				};
	const row: NewTediCallCost = {
		id: crypto.randomUUID(),
		orgId: admission.organizationId,
		tediId: null,
		gatewayLogId: `retrieval:${admission.executionId}`,
		gatewayId: `retrieval:${admission.surface}`,
		snapshotAt: occurredAt,
		model: admission.model,
		provider: "workers-ai",
		executionId: admission.executionId,
		billingReservationId: admission.billingReservationId,
		sessionType: "kernel",
		source: `retrieval:${admission.surface}`,
		inputTokens: tokens.inputTokens,
		outputTokens: tokens.outputTokens,
		cacheReadTokens: 0,
		cacheWriteTokens: 0,
		totalTokens: tokens.inputTokens + tokens.outputTokens,
		estimatedCostUsd: price.costUsd,
		callDurationMs: usage.callDurationMs ?? null,
		rateVersionId: price.rateVersionId,
		costBasis: price.costUsd === null ? "unknown" : "governed_estimate",
		costReason: price.costUsd === null ? price.reason : null,
		sessionCount: 1,
		success: true,
		cached: false,
		dataQuality: price.costUsd === null ? "quarantined_no_pricing" : "ok",
	};
	const inserted = await insertCallCosts(db, [row]);
	emitCallCostDataPoints(env.D1_REQUESTS, inserted.map(callCostAnalyticsEvent));
}
