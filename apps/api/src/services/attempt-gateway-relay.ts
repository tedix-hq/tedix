import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import { gatewayCodingRoute } from "@tedix/api-contract/utils/runner-providers";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb } from "@tedix/db/core-store/scope";
import type { DbClient } from "@tedix/db/client";
import {
	OWN_KEY_ATTEMPT_GATEWAY_ID,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { resolveGatewayHeaders } from "./provider-key-admission";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempts";
import { ACTIVE_ATTEMPT_STATES } from "@tedix/db/queries/work-items/factory-state";
import type { NewTediCallCost } from "@tedix/db/schema/tedis";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import {
	signKernelWsTokenPayload,
	verifySignedTokenPayload,
} from "../kernel/ws-token";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { gatewayCallPricing } from "./gateway-usage";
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

/** Why the gateway's monthly spend limit refuses another call, or null. */
export async function gatewaySpendLimitProblem(
	db: DbClient,
	orgId: string,
	route: { providerId: string; provider: RunnerProviders[string] },
	now = new Date(),
) {
	const limit = route.provider.monthlySpendLimitUsd;
	if (limit === undefined) return null;
	const since = providerKeySpendMonthStart(now);
	const spent = await sumProviderKeySpend(db, {
		organizationId: orgId,
		provider: "tenant",
		providerResource: null,
		gatewayProviderId: route.providerId,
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
 * OpenAI Chat Completions for a runner Attempt routed to one of the
 * organization's gateways. The bearer key `issueAttemptProviderCredential`
 * minted must be unexpired, and on every call the Attempt must still be live
 * and routed to this gateway and model, the gateway on, listing the model and
 * under its monthly spend limit. The call goes to the gateway with the
 * organization's key; each answered call writes one ledger row at the
 * models.dev price, with no execution so no Tedix credits move.
 */
export async function handleAttemptGatewayRequest(
	request: Request,
	env: RelayEnv,
	waitUntil: (work: Promise<unknown>) => void,
	now = Date.now(),
	db: DbClient = coreDb(env),
): Promise<Response> {
	const path = new URL(request.url).pathname.slice(ATTEMPT_GATEWAY_PATH.length);
	const bearer = /^Bearer\s+(\S+)$/i.exec(
		request.headers.get("authorization") ?? "",
	)?.[1];
	const claims = bearer
		? await verifyAttemptGatewayKey(env, bearer, now)
		: null;
	if (!claims)
		return error(401, "The Attempt gateway key is missing, wrong or expired");
	if (path === "/models" && request.method === "GET")
		return Response.json({
			object: "list",
			data: [{ id: claims.model, object: "model", owned_by: claims.provider }],
		});
	if (path !== "/chat/completions" || request.method !== "POST")
		return error(404, "The relay answers POST /chat/completions only");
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
	const route = gatewayCodingRoute(
		providers,
		`${claims.provider}/${claims.model}`,
	);
	if (!route || "problem" in route)
		return error(
			409,
			route?.problem ?? `${claims.provider} cannot run this Attempt`,
		);
	const target = `${route.baseUrl}/chat/completions`;
	const blocked = modelRouteTargetBlockReason(target);
	if (blocked) return error(409, blocked);
	const limited = await gatewaySpendLimitProblem(
		db,
		claims.orgId,
		route,
		new Date(now),
	);
	if (limited) return error(429, limited);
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
	// A stream reports its usage only when asked; the ledger needs it.
	if (body.stream === true)
		body.stream_options = {
			...(body.stream_options && typeof body.stream_options === "object"
				? body.stream_options
				: {}),
			include_usage: true,
		};
	const secret = await getOrgSecret(db, claims.orgId, route.secretRef);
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
			`The ${route.provider.name} gateway key is missing or unreadable. Replace it on Settings > Providers.`,
		);
	const { applyGatewayKey, tapGatewayUsage } =
		await import("@tedix/workers-ai/customer-gateway");
	const headers = new Headers({
		"content-type": "application/json",
		accept: request.headers.get("accept") ?? "application/json",
	});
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
	const upstream = await fetch(target, {
		method: "POST",
		headers,
		body: JSON.stringify(body),
		signal: request.signal,
		// Workers rejects `redirect: "error"`; a redirect comes back as non-ok.
		redirect: "manual",
	}).catch(() => null);
	if (!upstream) return error(502, `${route.provider.name} did not answer`);
	if (!upstream.ok) return upstream;
	return tapGatewayUsage(upstream, (usage) => {
		if (!usage) return;
		waitUntil(
			recordAttemptGatewayCall(env, db, claims, route.baseUrl, {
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
	});
}

/**
 * The ledger row of one relayed gateway call: pass-through at the models.dev
 * price of the gateway's model, no execution so no Tedix credits move, and
 * counted against the gateway's monthly spend limit.
 */
export async function recordAttemptGatewayCall(
	env: RelayEnv,
	db: DbClient,
	claims: AttemptGatewayClaims,
	baseUrl: string,
	usage: {
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
	},
) {
	if (usage.inputTokens + usage.outputTokens === 0) return [];
	const providerOrigin = new URL(baseUrl).origin;
	const estimate = await estimateModelsDevCost(
		db,
		gatewayCallPricing(providerOrigin, claims.model),
		usage,
	).catch(() => null);
	const row: NewTediCallCost = {
		id: crypto.randomUUID(),
		orgId: claims.orgId,
		tediId: null,
		gatewayLogId: `${OWN_KEY_ATTEMPT_GATEWAY_ID}:${claims.attemptId}:${crypto.randomUUID()}`,
		gatewayId: OWN_KEY_ATTEMPT_GATEWAY_ID,
		snapshotAt: new Date().toISOString(),
		model: `${claims.provider}/${claims.model}`,
		provider: "tenant",
		providerResource: null,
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
		costReason: estimate ? "models_dev_estimate" : "missing_rate",
		sessionCount: 1,
		success: true,
		cached: false,
		dataQuality: estimate ? "ok" : "quarantined_no_pricing",
	};
	const inserted = await insertCallCosts(db, [row]);
	emitCallCostDataPoints(env.D1_REQUESTS, inserted.map(callCostAnalyticsEvent));
	return inserted;
}
