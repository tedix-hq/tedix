import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import { modelInputModality } from "@tedix/api-contract/schemas/data-residency";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import { VENDOR_KEY_ORIGINS } from "@tedix/api-contract/schemas/provider-execution";
import {
	gatewayCodingRoute,
	ownKeyCodingRoute,
	type CodingRelayVendor,
} from "@tedix/api-contract/utils/runner-providers";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import type { DbClient } from "@tedix/db/client";
import {
	OWN_KEY_ATTEMPT_GATEWAY_ID,
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { resolveGatewayHeaders } from "./provider-key-admission";
import {
	authorizeRouteResidency,
	DataResidencyError,
	type ResidencyDestination,
} from "./data-residency";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { ACTIVE_ATTEMPT_STATES } from "@tedix/db/queries/work-items/factory-state";
import type { NewTediCallCost } from "@tedix/db/schema/tedis";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import {
	signKernelWsTokenPayload,
	verifySignedTokenPayload,
} from "../kernel/ws-token";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { estimateGatewayCost } from "./gateway-usage";
import { estimateModelsDevCost } from "./models-dev-catalog";

/** How long an Attempt's gateway key lasts; every call also needs the Attempt live. */
export const ATTEMPT_GATEWAY_KEY_SECONDS = 4 * 60 * 60;
const KEY_SCOPE = "work-attempt:gateway";
/** Where the relay answers, under the API origin. */
export const ATTEMPT_GATEWAY_PATH = "/work-attempts/gateway/v1";

type RelayEnv = CoreStoreEnv & {
	API_URL?: string;
	PLATFORM_SERVICE_TOKEN?: string;
	SECRETS_MASTER_KEY?: string;
	D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
};

interface AttemptGatewayClaims {
	orgId: string;
	workItemId: string;
	attemptId: string;
	provider: string;
	model: string;
}

/**
 * A key for Tedix's relay to the organization's gateway, signed for one
 * Attempt, gateway and model. It carries no gateway key.
 */
export async function mintAttemptGatewayKey(
	env: RelayEnv,
	claims: AttemptGatewayClaims,
	now = Date.now(),
): Promise<{ baseUrl: string; apiKey: string; expiresAt: string }> {
	if (!env.PLATFORM_SERVICE_TOKEN || !env.API_URL)
		throw new Error("The gateway relay is not configured");
	const exp = now + ATTEMPT_GATEWAY_KEY_SECONDS * 1000;
	return {
		baseUrl: new URL(ATTEMPT_GATEWAY_PATH, env.API_URL).toString(),
		apiKey: await signKernelWsTokenPayload(
			{ scope: KEY_SCOPE, ...claims, exp },
			env.PLATFORM_SERVICE_TOKEN,
		),
		expiresAt: new Date(exp).toISOString(),
	};
}

async function verifyAttemptGatewayKey(
	env: RelayEnv,
	key: string,
	now: number,
): Promise<AttemptGatewayClaims | null> {
	const payload = await verifySignedTokenPayload(
		key,
		env.PLATFORM_SERVICE_TOKEN ?? "",
	);
	if (
		payload?.scope !== KEY_SCOPE ||
		typeof payload.exp !== "number" ||
		payload.exp <= now
	)
		return null;
	const fields = ["orgId", "workItemId", "attemptId", "provider", "model"];
	if (
		fields.some((name) => typeof payload[name] !== "string" || !payload[name])
	)
		return null;
	return payload as unknown as AttemptGatewayClaims;
}

const usd = (value: number) => `$${value.toFixed(2)}`;

type RelayRoute = {
	providerId: string;
	provider: RunnerProviders[string];
} & (
	| { vendor: "gateway" }
	| { vendor: Exclude<CodingRelayVendor, "azure-openai"> }
	| { vendor: "azure-openai"; resource: string }
);

/**
 * How the relayed calls are counted: the provider and resource chat records
 * for the same key, so one monthly spend limit covers chat and coding.
 */
function relaySpendIdentity(route: RelayRoute) {
	if (route.vendor === "gateway")
		return {
			provider: "tenant" as const,
			providerResource: null,
			gatewayProviderId: route.providerId,
		};
	return providerKeySpendAttribution(
		{},
		route.providerId,
		route.provider.apiKey!,
	);
}

/** The vendor's API the relay calls with the organization's key. */
function relayUpstreamBaseUrl(
	route: Exclude<RelayRoute, { vendor: "gateway" }>,
) {
	switch (route.vendor) {
		case "azure-openai":
			return `https://${route.resource}.openai.azure.com/openai/v1`;
		case "google":
			// The Gemini API's OpenAI-compatible Chat Completions.
			return `${VENDOR_KEY_ORIGINS["google-ai-studio"]}/v1beta/openai`;
		default:
			return `${VENDOR_KEY_ORIGINS[route.vendor]}/v1`;
	}
}

/** The key or gateway an Attempt's coding route sends its model calls to. */
export type CodingRouteTarget = { providerId: string; model: string } & (
	| { vendor: "gateway"; baseUrl: string }
	| { vendor: "azure-openai"; resource: string }
	| { vendor: "aws-bedrock"; region: string; accountId: string }
	| { vendor: Exclude<CodingRelayVendor, "azure-openai"> }
);

/**
 * Where a coding route's calls are processed: the endpoint (with its region),
 * account and model. The relay and direct credentials reach it without
 * Tedix's AI Gateway, so no gateway account sits in between.
 */
export function codingRouteDestination(
	route: CodingRouteTarget,
): ResidencyDestination {
	const direct = { gatewayAccountId: null, gatewayId: null };
	switch (route.vendor) {
		case "gateway":
			return {
				...direct,
				provider: "tenant",
				requestModel: `${route.providerId}/${route.model}`,
				providerOrigin: new URL(route.baseUrl).origin,
				providerResource: null,
				deployment: route.model,
			};
		case "azure-openai":
			return {
				...direct,
				provider: "azure-openai",
				requestModel: route.model,
				providerOrigin: `https://${route.resource.toLowerCase()}.openai.azure.com`,
				providerResource: route.resource,
				deployment: route.model,
			};
		case "aws-bedrock":
			return {
				...direct,
				provider: "aws-bedrock",
				requestModel: route.model,
				providerOrigin: route.model.startsWith("anthropic.")
					? `https://bedrock-mantle.${route.region}.api.aws`
					: `https://bedrock-runtime.${route.region}.amazonaws.com`,
				providerResource: route.accountId,
				deployment: route.model,
			};
		default: {
			const provider =
				route.vendor === "google" ? "google-ai-studio" : route.vendor;
			return {
				...direct,
				provider,
				requestModel: route.model,
				providerOrigin: VENDOR_KEY_ORIGINS[provider],
				providerResource: null,
				deployment: route.model,
			};
		}
	}
}

/**
 * Why the organization's data residency refuses this coding route for the
 * given kinds of input, or null. An EU-only organization runs an Attempt only
 * on a route whose exact endpoint, account and model are verified EU.
 */
export async function codingRouteResidencyProblem(
	db: DbClient,
	orgId: string,
	route: CodingRouteTarget,
	modalities: ReadonlyArray<"text" | "image" | "unknown">,
	now = Date.now(),
): Promise<string | null> {
	try {
		await authorizeRouteResidency({
			db,
			organizationId: orgId,
			execution: codingRouteDestination(route),
			now,
			modalities,
		});
		return null;
	} catch (error) {
		if (error instanceof DataResidencyError)
			return error.message.slice(error.code.length + 2);
		throw error;
	}
}

/** Why the provider's monthly spend limit refuses another call, or null. */
export async function relaySpendLimitProblem(
	db: DbClient,
	orgId: string,
	route: RelayRoute,
	now = new Date(),
) {
	const limit = route.provider.monthlySpendLimitUsd;
	if (limit === undefined) return null;
	const since = providerKeySpendMonthStart(now);
	const spent = await sumProviderKeySpend(db, {
		organizationId: orgId,
		...relaySpendIdentity(route),
		since,
	});
	return spent.costUsd >= limit
		? `${route.provider.name} reached its monthly spend limit of ${usd(limit)}: ${usd(spent.costUsd)} spent since ${since.slice(0, 10)}. An organization owner can raise or remove the limit on Settings > Providers.`
		: null;
}

const error = (status: number, message: string) =>
	Response.json(
		{ error: { message, type: "tedix_gateway_relay", code: status } },
		{ status },
	);

/**
 * Native Messages, Responses and Chat Completions for an Attempt routed to an
 * organization's key or gateway. The bearer key `issueAttemptProviderCredential`
 * minted must be unexpired, and on every call the Attempt must still be live
 * and routed to this gateway and model, the gateway on, listing the model and
 * under its monthly spend limit. The call goes to the gateway with the
 * organization's key. Each answered call writes a usage row with its
 * estimated cost, with no execution so no Tedix credits move.
 */
export async function handleAttemptGatewayRequest(
	request: Request,
	env: RelayEnv,
	waitUntil: (work: Promise<unknown>) => void,
	now = Date.now(),
	db: DbClient = coreDb(env),
): Promise<Response> {
	const path = new URL(request.url).pathname.slice(ATTEMPT_GATEWAY_PATH.length);
	const bearer =
		request.headers.get("x-api-key") ??
		/^Bearer\s+(\S+)$/i.exec(request.headers.get("authorization") ?? "")?.[1];
	const claims = bearer
		? await verifyAttemptGatewayKey(env, bearer, now)
		: null;
	if (!claims)
		return error(401, "The Attempt gateway key is missing, wrong or expired");
	const attempt = await getRecordedWorkItemAttempt(db, claims);
	const routing = attempt?.metadata?.routing as
		| { modelProvider?: unknown; model?: unknown }
		| undefined;
	if (
		!attempt ||
		!(ACTIVE_ATTEMPT_STATES as readonly string[]).includes(
			attempt.runtimeState,
		) ||
		!attempt.expiresAt ||
		Date.parse(attempt.expiresAt) <= now ||
		routing?.modelProvider !== claims.provider ||
		routing.model !== claims.model
	)
		return error(403, "This Attempt is no longer live on this gateway");
	const providers = await getOrganizationProviders(db, claims.orgId);
	const ref = `${claims.provider}/${claims.model}`;
	const gateway = gatewayCodingRoute(providers, ref);
	const route =
		gateway && !("problem" in gateway)
			? { ...gateway, vendor: "gateway" as const }
			: (gateway ?? ownKeyCodingRoute(providers, ref));
	if (!route || "problem" in route || route.vendor === "aws-bedrock")
		return error(409, `${claims.provider} cannot run this Attempt`);
	// Recheck the organization's authorization after minting before using its key.
	if (route.provider.useForCodingWork !== true)
		return error(
			403,
			`${route.provider.name} is not turned on for coding Work`,
		);
	const limited = await relaySpendLimitProblem(
		db,
		claims.orgId,
		route,
		new Date(now),
	);
	if (limited) return error(429, limited);
	if (path === "/models" && request.method === "GET")
		return Response.json({
			object: "list",
			data: [{ id: claims.model, object: "model", owned_by: claims.provider }],
		});
	const vendor = route.vendor;
	const allowed =
		vendor === "anthropic"
			? path === "/messages" || path === "/messages/count_tokens"
			: path === "/chat/completions" ||
				(vendor === "openai" && path === "/responses");
	if (!allowed || request.method !== "POST")
		return error(
			404,
			"This endpoint is unavailable for the Attempt's provider",
		);
	const baseUrl =
		route.vendor === "gateway" ? route.baseUrl : relayUpstreamBaseUrl(route);
	const target = `${baseUrl}${path}`;
	const blocked = modelRouteTargetBlockReason(target);
	if (blocked) return error(409, blocked);
	let body: Record<string, unknown>;
	try {
		const parsed: unknown = await request.json();
		if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
			throw new Error();
		body = parsed as Record<string, unknown>;
	} catch {
		return error(400, "The request body is not a JSON object");
	}
	if (body.model !== claims.model)
		return error(400, `This Attempt runs ${claims.model} only`);
	// Checked per call on the input it carries; a refused call is never retried elsewhere.
	const residency = await codingRouteResidencyProblem(
		db,
		claims.orgId,
		route,
		[modelInputModality(JSON.stringify(body))],
		now,
	);
	if (residency) return error(403, residency);
	// A stream reports its usage only when asked; the ledger needs it.
	if (body.background === true)
		return error(
			400,
			"Background responses are unavailable for a Work Attempt",
		);
	if (path === "/chat/completions" && body.stream === true)
		body.stream_options = {
			...(body.stream_options && typeof body.stream_options === "object"
				? body.stream_options
				: {}),
			include_usage: true,
		};
	const secretRef =
		route.vendor === "gateway"
			? route.secretRef
			: route.provider.apiKey!.secretRef;
	const secret = await getOrgSecret(db, claims.orgId, secretRef);
	const apiKey =
		secret && env.SECRETS_MASTER_KEY
			? (
					await decryptSecret(
						env.SECRETS_MASTER_KEY,
						claims.orgId,
						secret.encryptedValue,
					)
				).trim()
			: "";
	if (apiKey.length < 8)
		return error(
			409,
			`The ${route.provider.name} key is missing or unreadable. Replace it on Settings > Providers.`,
		);
	const { applyGatewayKey, nativeProviderUsage, tapGatewayUsage } =
		await import("@tedix/workers-ai/customer-gateway");
	const headers = new Headers({
		"content-type": "application/json",
		accept: request.headers.get("accept") ?? "application/json",
	});
	if (route.vendor === "gateway") {
		const extra = await resolveGatewayHeaders(
			db,
			env.SECRETS_MASTER_KEY!,
			claims.orgId,
			route.headerSecretRefs,
		);
		if (!extra.ok)
			return error(
				409,
				`The ${route.provider.name} gateway header ${extra.missing} is missing or unreadable. Replace its secret on Settings > Providers.`,
			);
		applyGatewayKey(headers, target, apiKey, extra.headers);
	} else if (route.vendor === "azure-openai") {
		headers.set("api-key", apiKey);
	} else if (vendor === "anthropic") {
		headers.set("x-api-key", apiKey);
		headers.set(
			"anthropic-version",
			request.headers.get("anthropic-version") ?? "2023-06-01",
		);
		const beta = request.headers.get("anthropic-beta");
		if (beta) headers.set("anthropic-beta", beta);
	} else {
		headers.set("authorization", `Bearer ${apiKey}`);
	}
	const upstream = await fetch(target, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
		signal: request.signal,
		// Workers rejects `redirect: "error"`; a redirect comes back as non-ok.
		redirect: "manual",
	}).catch(() => null);
	if (!upstream) return error(502, `${route.provider.name} did not answer`);
	if (vendor !== "gateway" && !upstream.ok)
		return error(
			upstream.status >= 400 ? upstream.status : 502,
			`${route.provider.name} refused the request (${upstream.status})`,
		);
	if (!upstream.ok || path === "/messages/count_tokens") return upstream;
	return tapGatewayUsage(
		upstream,
		(usage) => {
			if (!usage) return;
			waitUntil(
				recordAttemptGatewayCall(env, db, claims, baseUrl, route, {
					inputTokens: usage.inputTokens ?? 0,
					outputTokens: usage.outputTokens ?? 0,
					cacheReadTokens: usage.cacheReadTokens ?? 0,
					cacheWriteTokens: usage.cacheWriteTokens ?? 0,
				}).catch((cause: unknown) =>
					console.warn("Attempt gateway ledger row failed", {
						workItemId: claims.workItemId,
						attemptId: claims.attemptId,
						message: String(cause).slice(0, 200),
					}),
				),
			);
		},
		path !== "/chat/completions" &&
			(vendor === "anthropic" || vendor === "openai")
			? (body, previous) => nativeProviderUsage(vendor, body, previous)
			: undefined,
	);
}

/**
 * The ledger row of one relayed call. Its estimated cost counts against the
 * provider's monthly spend limit.
 */
async function recordAttemptGatewayCall(
	env: RelayEnv,
	db: DbClient,
	claims: AttemptGatewayClaims,
	baseUrl: string,
	route: RelayRoute,
	usage: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	},
) {
	if (usage.inputTokens + usage.outputTokens === 0) return [];
	const { vendor } = route;
	const providerOrigin = new URL(baseUrl).origin;
	const spend = relaySpendIdentity(route);
	const estimate = await (
		vendor === "gateway"
			? estimateGatewayCost(
					db,
					providerOrigin,
					claims.model,
					usage,
					() => route.provider.models[claims.model],
				)
			: estimateModelsDevCost(
					db,
					{
						// Azure deployments use the names of the OpenAI models they serve.
						providerOrigin:
							vendor === "azure-openai"
								? VENDOR_KEY_ORIGINS.openai
								: providerOrigin,
						modelId: claims.model,
					},
					usage,
				).then(
					(estimate) =>
						estimate && { ...estimate, costReason: "models_dev_estimate" },
				)
	).catch(() => null);
	const row: NewTediCallCost = {
		id: crypto.randomUUID(),
		orgId: claims.orgId,
		tediId: null,
		gatewayLogId: `${OWN_KEY_ATTEMPT_GATEWAY_ID}:${claims.attemptId}:${crypto.randomUUID()}`,
		gatewayId: OWN_KEY_ATTEMPT_GATEWAY_ID,
		snapshotAt: new Date().toISOString(),
		model:
			vendor === "gateway"
				? `${claims.provider}/${claims.model}`
				: claims.model,
		provider: spend.provider,
		providerResource: spend.providerResource,
		providerBaseUrl: providerOrigin,
		deployment: claims.model,
		runId: null,
		workItemId: claims.workItemId,
		sessionType: "kernel",
		source: `${claims.provider}:runner`,
		...usage,
		cacheReadTokens: Math.min(usage.cacheReadTokens, usage.inputTokens),
		cacheWriteTokens: Math.min(usage.cacheWriteTokens, usage.inputTokens),
		totalTokens: usage.inputTokens + usage.outputTokens,
		estimatedCostUsd: estimate?.costUsd ?? null,
		executionId: null,
		rateVersionId: estimate?.rateVersionId ?? null,
		costBasis: estimate ? "governed_estimate" : "unknown",
		costReason: estimate?.costReason ?? "missing_rate",
		sessionCount: 1,
		success: true,
		cached: false,
		dataQuality: estimate ? "ok" : "quarantined_no_pricing",
	};
	const inserted = await insertCallCosts(db, [row]);
	emitCallCostDataPoints(env.D1_REQUESTS, inserted.map(callCostAnalyticsEvent));
	return inserted;
}
