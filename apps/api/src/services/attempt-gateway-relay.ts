import { modelRouteTargetBlockReason } from "@tedix/api-contract/schemas/model-route";
import { callCostAnalyticsEvent } from "@tedix/api-contract/schemas/call-cost-analytics";
import { modelInputModality } from "@tedix/api-contract/schemas/data-residency";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import { VENDOR_KEY_ORIGINS } from "@tedix/api-contract/schemas/provider-execution";
import {
	gatewayCodingRoute,
	ownKeyCodingRoute,
	parseAwsKeySecret,
} from "@tedix/api-contract/utils/runner-providers";
import { AwsV4Signer } from "aws4fetch";
import type { CoreStoreEnv } from "@tedix/db/core-store/client";
import { coreDb, withCoreStore } from "@tedix/db/core-store/scope";
import type { DbClient } from "@tedix/db/client";
import { OWN_KEY_ATTEMPT_GATEWAY_ID } from "@tedix/db/queries/billing/provider-key-spend";
import {
	KEY_SECRETS_UNAVAILABLE_MESSAGE,
	keySecretValue,
	readKeySecret,
	resolveGatewayHeaders,
	unreadableKeyMessage,
} from "./provider-key-secrets";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { insertCallCosts } from "@tedix/db/queries/tedi-usage";
import { getRecordedWorkItemAttempt } from "@tedix/db/queries/work-items/attempt-reads";
import { ACTIVE_ATTEMPT_STATES } from "@tedix/db/queries/work-items/factory-state";
import type { NewTediCallCost } from "@tedix/db/schema/tedi-usage";
import {
	ATTEMPT_GATEWAY_PATH,
	verifyAttemptGatewayKey,
	type AttemptGatewayClaims,
} from "./attempt-gateway-key";
import {
	bedrockRelayModel,
	codingRouteResidencyProblem,
	relayUpstreamBaseUrl,
} from "./attempt-gateway-model-route";
import {
	relaySpendIdentity,
	relaySpendLimitProblem,
	type RelaySpendRoute,
} from "./attempt-gateway-spend";
import { emitCallCostDataPoints } from "../lib/analytics-engine-call-costs";
import { estimateGatewayCost } from "./gateway-usage";
import { estimateModelsDevCost } from "./models-dev-catalog";

const UPSTREAM_HEADER_TIMEOUT_MS = 60_000;

type RelayEnv = CoreStoreEnv & {
	PLATFORM_SERVICE_TOKEN?: string;
	SECRETS_MASTER_KEY?: string;
	D1_REQUESTS?: Parameters<typeof emitCallCostDataPoints>[0];
};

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
	if (
		!route ||
		"problem" in route ||
		(route.vendor === "aws-bedrock" && !bedrockRelayModel(route.model))
	)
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
		providers,
	);
	if (limited) return error(429, limited);
	if (path === "/models" && request.method === "GET")
		return Response.json({
			object: "list",
			data: [{ id: claims.model, object: "model", owned_by: claims.provider }],
		});
	const vendor = route.vendor;
	// A Bedrock key's Anthropic models speak Anthropic Messages.
	const protocol = vendor === "aws-bedrock" ? "anthropic" : vendor;
	const allowed =
		vendor === "aws-bedrock"
			? path === "/messages"
			: vendor === "anthropic"
				? path === "/messages" || path === "/messages/count_tokens"
				: path === "/chat/completions" ||
					(vendor === "openai" && path === "/responses");
	if (!allowed || request.method !== "POST")
		return error(
			404,
			"This endpoint is unavailable for the Attempt's provider",
		);
	const baseUrl = relayUpstreamBaseUrl(route);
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
	// As in chat: Bedrock's published rates price standard inference and
	// five-minute cache writes only, and the limit needs a priced call.
	if (
		vendor === "aws-bedrock" &&
		(body.service_tier !== undefined ||
			/"ttl"\s*:\s*"1h"/.test(JSON.stringify(body)))
	)
		return error(
			400,
			"Bedrock service tiers and one-hour cache writes are unavailable for a Work Attempt",
		);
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
	const keySecret = await readKeySecret(
		{ db, masterKey: env.SECRETS_MASTER_KEY, organizationId: claims.orgId },
		{ secretRef },
	);
	if (keySecret.kind === "no_master_key")
		return error(503, KEY_SECRETS_UNAVAILABLE_MESSAGE);
	const apiKey = keySecretValue(keySecret);
	const awsKey =
		route.vendor === "aws-bedrock" ? parseAwsKeySecret(apiKey) : null;
	if (apiKey.length < 8 || (route.vendor === "aws-bedrock" && !awsKey))
		return error(409, unreadableKeyMessage(route.provider.name));
	const { applyGatewayKey, nativeProviderUsage, tapGatewayUsage } =
		await import("@tedix/workers-ai/customer-gateway");
	if (vendor === "gateway") {
		const { signGeminiToolCalls } =
			await import("@tedix/workers-ai/gemini-tool-signatures");
		signGeminiToolCalls(body, claims.model);
	}
	const payload = JSON.stringify(body);
	let headers = new Headers({
		"content-type": "application/json",
		accept: request.headers.get("accept") ?? "application/json",
	});
	if (route.vendor === "aws-bedrock" && awsKey) {
		// Signed like chat's Bedrock Messages calls: the Anthropic headers
		// are added after signing, so only host, date and type are signed.
		headers = new Headers(
			(
				await new AwsV4Signer({
					url: target,
					method: "POST",
					headers,
					body: payload,
					...awsKey,
					region: route.region,
					service: "bedrock-mantle",
				}).sign()
			).headers,
		);
		headers.set(
			"anthropic-version",
			request.headers.get("anthropic-version") ?? "2023-06-01",
		);
		const beta = request.headers.get("anthropic-beta");
		if (beta) headers.set("anthropic-beta", beta);
	} else if (route.vendor === "gateway") {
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
	const headerDeadline = new AbortController();
	const timeoutReason = new DOMException(
		"Upstream headers timed out",
		"TimeoutError",
	);
	const signal = AbortSignal.any([request.signal, headerDeadline.signal]);
	const timer = setTimeout(
		() => headerDeadline.abort(timeoutReason),
		UPSTREAM_HEADER_TIMEOUT_MS,
	);
	let upstream: Response;
	try {
		upstream = await fetch(target, {
			method: "POST",
			headers,
			body: payload,
			signal,
			// Workers rejects `redirect: "error"`; a redirect comes back as non-ok.
			redirect: "manual",
		});
	} catch {
		if (signal.reason === timeoutReason)
			return error(504, `${route.provider.name} did not answer in time`);
		return error(502, `${route.provider.name} did not answer`);
	} finally {
		// Stop the deadline at headers so it cannot abort the response body.
		clearTimeout(timer);
	}
	if (upstream.status === 401 || upstream.status === 403)
		return error(
			502,
			`${route.provider.name} rejected its provider key (${upstream.status}). Check the key in Settings > Providers.`,
		);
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
			// The reply can end long after the request closed its database client,
			// so the row gets a client of its own.
			waitUntil(
				withCoreStore(
					env,
					() =>
						recordAttemptGatewayCall(
							env,
							coreDb(env),
							claims,
							baseUrl,
							route,
							providers,
							{
								inputTokens: usage.inputTokens ?? 0,
								outputTokens: usage.outputTokens ?? 0,
								cacheReadTokens: usage.cacheReadTokens ?? 0,
								cacheWriteTokens: usage.cacheWriteTokens ?? 0,
							},
						),
					undefined,
					undefined,
					"attempt-gateway-ledger",
					true,
				).catch((cause: unknown) =>
					console.warn("Attempt gateway ledger row failed", {
						workItemId: claims.workItemId,
						attemptId: claims.attemptId,
						message: String(cause).slice(0, 200),
					}),
				),
			);
		},
		path !== "/chat/completions" &&
			(protocol === "anthropic" || protocol === "openai")
			? (body, previous) => nativeProviderUsage(protocol, body, previous)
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
	route: RelaySpendRoute,
	providers: RunnerProviders,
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
	const spend = relaySpendIdentity(route, providers);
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
