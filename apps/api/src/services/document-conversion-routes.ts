import { coreQueryDb } from "@tedix/db/core-store/scope";
import type { DbClient } from "@tedix/db/client";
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
import { authorizeRouteResidency, DataResidencyError } from "./data-residency";
import type { DocumentConversionEnv } from "./document-conversion";
import { keySecretValue, readKeySecret } from "./provider-key-secrets";
import { keySpendLimitRefusal } from "./provider-key-spend-limit";
import { requireUnrestrictedModelEgress } from "./unrouted-model-egress";

/** The ledger's model name for Workers AI document conversion. */
export const DOCUMENT_CONVERSION_MODEL = "tomarkdown";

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

export type PlannedRoute =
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

export async function admitRoute(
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
export type ConversionResult = Converted | { format: "error"; error: string };

/** Convert on the organization's own Cloudflare account over the REST API. */
export async function convertOnOwnAccount(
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
