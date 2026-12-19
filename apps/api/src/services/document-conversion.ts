/**
 * Providers admission for document conversion (PDF to Markdown).
 *
 * Content ingest, workspace file reads and Google Drive PDF reads turn a PDF
 * into Markdown with Workers AI `toMarkdown`. Each conversion runs on one
 * route the organization's Providers admit:
 *
 * - its own Workers AI key (Settings > Providers), tried in Providers order.
 *   The call goes to the key's Cloudflare account over the REST API, counts
 *   against the key's monthly spend limit, and writes a tenant-paid ledger
 *   row (gateway id `provider-document`) that shows in the key's usage.
 * - Tedix's Workers AI binding, only while Tedix credits are on and, after an
 *   own key, only when the organization allows fallback to Tedix included.
 *   Its ledger row has gateway id `tedix-document`.
 *
 * Data residency is checked on the final route before the document is sent.
 * No EU provider catalog entry covers document conversion, so an organization
 * that requires EU processing gets no conversion route. A route that cannot
 * be admitted, or whose provider call fails, moves the call to the next
 * admitted route; each move is written as `provider.transition`.
 *
 * Cloudflare does not charge for PDF conversion, so the receipt records the
 * call and its tokens at zero cost; no credits are held.
 */

import { coreDb, coreQueryDb } from "@tedix/db/core-store/scope";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import type { DbClient } from "@tedix/db/client";
import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import type { ModelPayer } from "@tedix/api-contract/schemas/model-catalog";
import { WORKERS_AI_KEY_ORIGIN } from "@tedix/api-contract/schemas/provider-execution";
import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import type { RunnerProvider } from "@tedix/api-contract/schemas/runner-providers";
import {
	runtimeInferenceDenialMessage,
	type RuntimeEntitlementDenialCode,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	orderedProviders,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-provider-order";
import {
	PROVIDER_DOCUMENT_GATEWAY_ID,
	TEDIX_DOCUMENT_GATEWAY_ID,
} from "@tedix/db/queries/billing/provider-key-spend";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { authorizeRouteResidency, DataResidencyError } from "./data-residency";
import { keySecretValue, readKeySecret } from "./provider-key-secrets";
import { keySpendLimitRefusal } from "./provider-key-spend-limit";
import {
	type ProviderTransition,
	recordProviderTransitions,
} from "./provider-transitions";
import { requireUnrestrictedModelEgress } from "./unrouted-model-egress";

/** The ledger's model name for Workers AI document conversion. */
export const DOCUMENT_CONVERSION_MODEL = "tomarkdown";

/** Where a conversion was asked for; part of each receipt's source. */
export type DocumentConversionSurface =
	| "content-ingest"
	| "workspace-file"
	| "drive-pdf";

export interface DocumentConversionEnv extends CoreStoreEnv {
	AI?: Pick<Ai, "toMarkdown">;
	SECRETS_MASTER_KEY?: string;
	D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
}

export interface DocumentConversionSubject {
	organizationId: string;
	tediId?: string | null;
	surface: DocumentConversionSurface;
}

/** No route was admitted; nothing was sent to a provider. */
export class DocumentConversionRefusal extends Error {
	readonly providerRequestSent = false;
	constructor(
		readonly code: RuntimeEntitlementDenialCode,
		message = runtimeInferenceDenialMessage(code),
	) {
		super(message);
		this.name = "DocumentConversionRefusal";
	}
}

/** The admitted provider could not convert this document. */
export class DocumentConversionFailed extends Error {
	constructor(readonly reason: string) {
		super(`Document conversion failed: ${reason}`);
		this.name = "DocumentConversionFailed";
	}
}

type PlannedRoute =
	| { payer: "tenant"; providerId: string; key: RunnerProvider }
	| { payer: "tedix"; providerId: "tedix/workers-ai" };

/**
 * Own enabled Workers AI keys in Providers order, then Tedix's binding when
 * Tedix may pay.
 */
export function planDocumentConversionRoutes(
	policy: OrganizationRunnerPolicy | null | undefined,
	tedixBinding: boolean,
): PlannedRoute[] {
	const tenant: PlannedRoute[] = orderedProviders(
		effectiveProviders(policy),
		policy?.sourceOrder,
	).flatMap(([providerId, key]): PlannedRoute[] =>
		key.enabled && key.kind === "api_key" && key.apiKey?.vendor === "workers-ai"
			? [{ payer: "tenant", providerId, key }]
			: [],
	);
	const tedixMayPay =
		tedixBinding &&
		!tedixCreditsOff(policy) &&
		(tenant.length === 0 || tedixFallbackAllowed(policy));
	return tedixMayPay
		? [...tenant, { payer: "tedix", providerId: "tedix/workers-ai" }]
		: tenant;
}

function residencyRefusal(error: unknown): never {
	if (error instanceof DataResidencyError)
		throw new DocumentConversionRefusal(
			error.code.toLowerCase() as RuntimeEntitlementDenialCode,
			error.message.slice(error.code.length + 2),
		);
	throw error;
}

type Admitted =
	| { kind: "tenant"; account: string; apiKey: string }
	| { kind: "tedix"; ai: Pick<Ai, "toMarkdown"> };

async function admitRoute(
	env: DocumentConversionEnv,
	db: DbClient,
	policy: OrganizationRunnerPolicy | null,
	organizationId: string,
	route: PlannedRoute,
	now: number,
): Promise<Admitted | { kind: "next"; code: RuntimeEntitlementDenialCode }> {
	if (route.payer === "tedix") {
		await requireUnrestrictedModelEgress(
			coreQueryDb(env),
			organizationId,
			"PDF text conversion",
		).catch(residencyRefusal);
		return { kind: "tedix", ai: env.AI! };
	}
	const key = route.key.apiKey!;
	const account = key.accountId?.trim();
	if (!account || !env.SECRETS_MASTER_KEY)
		return { kind: "next", code: "provider_key_unavailable" };
	// Unrestricted: null. EU: throws, as no catalog entry covers conversion.
	await authorizeRouteResidency({
		db,
		organizationId,
		execution: {
			provider: "workers-ai",
			requestModel: DOCUMENT_CONVERSION_MODEL,
			providerOrigin: WORKERS_AI_KEY_ORIGIN,
			providerResource: account,
			deployment: null,
			gatewayAccountId: null,
			gatewayId: null,
		},
		now,
		// The EU catalog verifies text and image models; conversion is neither.
		modalities: ["unknown"],
	}).catch(residencyRefusal);
	const overLimit = await keySpendLimitRefusal(
		{ db, organizationId, now },
		effectiveProviders(policy),
		{ id: route.providerId, provider: route.key },
	);
	if (overLimit) return { kind: "next", code: overLimit.response.code };
	const apiKey = keySecretValue(
		await readKeySecret(
			{ db, masterKey: env.SECRETS_MASTER_KEY, organizationId },
			key,
		),
	);
	if (apiKey.length < 8 || /[\r\n]/.test(apiKey))
		return { kind: "next", code: "provider_key_unavailable" };
	return { kind: "tenant", account, apiKey };
}

type Converted = { format: "markdown"; data: string; tokens: number };
type ConversionResult = Converted | { format: "error"; error: string };

/** Convert on the organization's own Cloudflare account over the REST API. */
async function convertOnOwnAccount(
	fetchImpl: typeof fetch,
	admitted: { account: string; apiKey: string },
	file: { name: string; blob: Blob },
	signal?: AbortSignal,
): Promise<ConversionResult> {
	const form = new FormData();
	form.append("files", file.blob, file.name);
	const response = await fetchImpl(
		`${WORKERS_AI_KEY_ORIGIN}/client/v4/accounts/${encodeURIComponent(admitted.account)}/ai/tomarkdown`,
		{
			method: "POST",
			headers: { Authorization: `Bearer ${admitted.apiKey}` },
			body: form,
			signal,
		},
	);
	if (!response.ok)
		throw new Error(`Workers AI toMarkdown HTTP ${response.status}`);
	const body = (await response.json()) as {
		success?: boolean;
		result?: Array<{
			format?: string;
			data?: string;
			tokens?: number;
			error?: string;
		}>;
	};
	const [result] = body.result ?? [];
	if (!body.success || !result)
		throw new Error("Workers AI toMarkdown returned no result");
	if (result.format === "markdown" && typeof result.data === "string")
		return {
			format: "markdown",
			data: result.data,
			tokens: Number.isSafeInteger(result.tokens) ? result.tokens! : 0,
		};
	return { format: "error", error: result.error ?? "unknown error" };
}

/** Write one attributed ledger row for a conversion a provider answered. */
async function recordConversion(
	env: DocumentConversionEnv,
	db: DbClient,
	subject: DocumentConversionSubject,
	input: {
		callId: string;
		route: PlannedRoute;
		account: string | null;
		tokens: number;
		success: boolean;
		now: string;
	},
) {
	const gatewayId =
		input.route.payer === "tenant"
			? PROVIDER_DOCUMENT_GATEWAY_ID
			: TEDIX_DOCUMENT_GATEWAY_ID;
	const inserted = await insertCallCosts(db, [
		{
			id: crypto.randomUUID(),
			orgId: subject.organizationId,
			tediId: subject.tediId ?? null,
			gatewayLogId: `${gatewayId}:${input.callId}:${input.route.providerId}`,
			gatewayId,
			snapshotAt: input.now,
			model: DOCUMENT_CONVERSION_MODEL,
			provider: "workers-ai",
			providerResource: input.account,
			providerBaseUrl: input.account ? WORKERS_AI_KEY_ORIGIN : null,
			deployment: null,
			runId: null,
			workItemId: null,
			sessionType: subject.tediId ? "tedi" : "kernel",
			// A key's spend reads `<provider id>:document:*` rows.
			source: `${input.route.providerId}:document:${subject.surface}`,
			inputTokens: 0,
			outputTokens: input.tokens,
			cacheReadTokens: 0,
			cacheWriteTokens: 0,
			totalTokens: input.tokens,
			// Cloudflare does not charge for PDF conversion.
			estimatedCostUsd: 0,
			executionId: null,
			rateVersionId: null,
			costBasis: "unknown",
			costReason:
				input.route.payer === "tenant"
					? "tenant_paid_free_conversion"
					: "tedix_paid_free_conversion",
			sessionCount: 1,
			success: input.success,
			cached: false,
			dataQuality: "ok",
		},
	]);
	emitCallCostDataPoints(env.D1_REQUESTS, inserted.map(callCostAnalyticsEvent));
}

const step = (
	from: PlannedRoute,
	to: PlannedRoute,
	reason: ProviderTransition["reason"],
): ProviderTransition => ({
	fromProvider: from.providerId,
	toProvider: to.providerId,
	fromPayer: from.payer satisfies ModelPayer,
	toPayer: to.payer satisfies ModelPayer,
	reason,
});

/**
 * Convert one PDF to Markdown on the first route the organization's
 * Providers admit. Throws {@link DocumentConversionRefusal} when no route is
 * admitted and {@link DocumentConversionFailed} when the provider answered
 * that this document cannot be converted.
 */
export async function convertDocumentToMarkdown(
	env: DocumentConversionEnv,
	subject: DocumentConversionSubject,
	file: { name: string; blob: Blob },
	options: {
		fetchImpl?: typeof fetch;
		nowMs?: () => number;
		signal?: AbortSignal;
	} = {},
): Promise<{
	data: string;
	tokens: number;
	providerId: string;
	payer: ModelPayer;
}> {
	const clock = options.nowMs ?? Date.now;
	const fetchImpl = options.fetchImpl ?? fetch;
	const { signal } = options;
	if (!subject.organizationId.trim())
		throw new DocumentConversionRefusal(
			"residency_policy_unavailable",
			"Organization attribution is required before document conversion. No document was sent.",
		);
	const db = coreDb(env);
	const policy =
		(await getOrganizationRunnerPolicy(db, subject.organizationId)) ?? null;
	const routes = planDocumentConversionRoutes(policy, !!env.AI);
	const callId = crypto.randomUUID();
	const transitions: ProviderTransition[] = [];
	let refusal: RuntimeEntitlementDenialCode | null = null;
	try {
		for (const [index, route] of routes.entries()) {
			signal?.throwIfAborted();
			const next = routes[index + 1];
			const admitted = await admitRoute(
				env,
				db,
				policy,
				subject.organizationId,
				route,
				clock(),
			);
			signal?.throwIfAborted();
			if (admitted.kind === "next") {
				refusal ??= admitted.code;
				if (next) transitions.push(step(route, next, admitted.code));
				continue;
			}
			let converted: ConversionResult;
			try {
				converted =
					admitted.kind === "tenant"
						? await convertOnOwnAccount(fetchImpl, admitted, file, signal)
						: ((await admitted.ai.toMarkdown(file)) as ConversionResult);
			} catch (error) {
				signal?.throwIfAborted();
				console.warn("Document conversion provider call failed", {
					providerId: route.providerId,
					exception: safeExceptionTopology(error),
				});
				refusal ??= "model_route_unavailable";
				if (next) transitions.push(step(route, next, "provider_failed"));
				continue;
			}
			await recordConversion(env, db, subject, {
				callId,
				route,
				account: admitted.kind === "tenant" ? admitted.account : null,
				tokens: converted.format === "markdown" ? converted.tokens : 0,
				success: converted.format === "markdown",
				now: new Date(clock()).toISOString(),
			});
			// The document itself will not convert on another route either.
			if (converted.format === "error")
				throw new DocumentConversionFailed(converted.error);
			return {
				data: converted.data,
				tokens: converted.tokens,
				providerId: route.providerId,
				payer: route.payer,
			};
		}
	} finally {
		if (transitions.length)
			await recordProviderTransitions(db, {
				organizationId: subject.organizationId,
				idempotencyKey: `document:${callId}`,
				model: DOCUMENT_CONVERSION_MODEL,
				transitions,
			});
	}
	if (refusal) throw new DocumentConversionRefusal(refusal);
	throw tedixCreditsOff(policy)
		? new DocumentConversionRefusal("tedix_credits_off")
		: new DocumentConversionRefusal(
				"model_route_unavailable",
				"No document conversion provider is available for this organization. An organization owner can add a Workers AI key on Settings > Providers.",
			);
}
