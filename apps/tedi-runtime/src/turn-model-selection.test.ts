import assert from "node:assert/strict";
import { generateText } from "ai";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import {
	gatewayExecutionIdentity,
	workersAiKeyExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { runnerProviderSchema } from "@tedix/api-contract/schemas/runner-providers";
import { organizationModelCatalog } from "@tedix/api-contract/utils/runner-providers";
import type { AzureChatEnv } from "./llm";
import { resolveModelRoute } from "./model-route";
import { privateInferenceOriginGuard } from "./runtime-inference-origin";
import {
	selectChatModelForTurn as selectConfiguredChat,
	selectJudgeModelForTurn as selectConfiguredJudge,
} from "./turn-model-selection";

const azureRef = "azure-openai/gpt-5.6-terra";
const workersRef = "workers-ai/@cf/openai/gpt-oss-120b";
const autoRef = "cloudflare/auto";
const bedrockRef = "aws-bedrock/anthropic.claude-opus-5-5";
const fixtureCatalog = modelCatalogConfig([
	modelCatalogEntry(azureRef, {}),
	modelCatalogEntry("azure-openai/gpt-6.1-terra", {}),
	modelCatalogEntry("workers-ai/@cf/qwen/qwen3.8-27b", {}),
	modelCatalogEntry("azure-openai/gpt-6-luna", {}),
	modelCatalogEntry("azure-openai/gpt-6.1-sol", {
		reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
	}),
	modelCatalogEntry(autoRef, {}),
	modelCatalogEntry(workersRef, {
		maxOutputTokens: 16000,
	}),
	modelCatalogEntry("azure-openai/default-chat", {}),
	modelCatalogEntry(bedrockRef, {}),
]);

function selectChatModelForTurn(
	...args: Parameters<typeof selectConfiguredChat>
) {
	args[8] ??= fixtureCatalog;
	return selectConfiguredChat(...args);
}

const minimalEnv = {
	AZURE_OPENAI_API_VERSION: "test",
	AZURE_CHAT_DEPLOYMENT: "default-chat",
};
const azureEnv: AzureChatEnv = {
	...minimalEnv,
	AZURE_OPENAI_RESOURCE: "test-resource",
	AI_GATEWAY_ACCOUNT_ID: "test-account",
	AI_GATEWAY_LLM_ID: "test-gateway",
	CF_AI_GATEWAY_TOKEN: "test-token",
	TEDI_JUDGE_MODEL_REF: azureRef,
};
const billedEnv = {
	SECRETS_MASTER_KEY: "fixture-signing-secret",
	TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
};
const metadata = { orgId: "org", tediId: "fixture-tedi" };

for (const missingGatewayConfig of [
	{ AI_GATEWAY_ACCOUNT_ID: undefined },
	{ AI_GATEWAY_LLM_ID: undefined },
	{ AI_GATEWAY_ACCOUNT_ID: " \t" },
]) {
	assert.throws(
		() => resolveModelRoute({ ...azureEnv, ...missingGatewayConfig }, autoRef),
		{
			name: "CloudflareAutoConfigurationError",
			message: /AI_GATEWAY_ACCOUNT_ID and AI_GATEWAY_LLM_ID/,
		},
	);
}

assert.deepEqual(
	selectConfiguredJudge(azureEnv, undefined, undefined, fixtureCatalog)
		.identity,
	{ provider: "azure-openai", model: "gpt-5.6-terra" },
	"the judge pin must override the ordinary chat selection",
);

{
	const env = { ...azureEnv, TEDI_AI_REQUEST_TIMEOUT_MS: "1000" };
	const route = resolveModelRoute(env, bedrockRef);
	assert.equal(Object.isFrozen(route.environment), true);
	env.TEDI_AI_REQUEST_TIMEOUT_MS = "2000";
	assert.equal(route.environment.TEDI_AI_REQUEST_TIMEOUT_MS, "1000");
}

// An organization's own key brings its AWS account and region, so the
// platform's own Bedrock settings are not needed to route the turn.
assert.deepEqual(
	selectChatModelForTurn(minimalEnv, { modelRef: bedrockRef }).identity,
	{ provider: "aws-bedrock", model: "anthropic.claude-opus-5-5" },
);

assert.deepEqual(
	selectChatModelForTurn(azureEnv, { modelRef: autoRef }).identity,
	{ provider: "workers-ai", model: autoRef },
	"authorized Auto selection applies to parent/operator turns without utility classification",
);

assert.throws(
	() =>
		selectChatModelForTurn(
			azureEnv,
			{ modelRef: autoRef },
			undefined,
			undefined,
			{
				surface: "judgment",
				authority: "authority-sensitive",
				reproducibility: "fixed-model-required",
				sovereignty: "unconstrained",
			},
		),
	/fixed-model or residency/,
);
assert.equal(
	selectConfiguredJudge(
		{ ...azureEnv, TEDI_JUDGE_MODEL_REF: undefined },
		undefined,
		undefined,
		fixtureCatalog,
	).identity.model,
	autoRef,
);

const wireGuardAdmission = (overrides?: Record<string, unknown>) =>
	Response.json({
		json: {
			allowed: true,
			settlementMode: "disabled",
			attributionVersion: 3,
			executionId: "12345678-1234-4123-8123-123456789abc",
			sendBefore: "2099-01-01T00:00:00.000Z",
			reservationId: null,
			expiresAt: null,
			estimatedCredits: null,
			...overrides,
		},
	});
const gatewayRef = "gateway/fixture/verifier-v1";
const gatewayBase = "https://gateway.example.com/v1";
const providerSettings = { enabled: true, billing: "Own account", efforts: [] };
const judgeProviders = {
	"key/workers-ai": runnerProviderSchema.parse({
		...providerSettings,
		name: "Fixture Workers AI",
		kind: "api_key",
		apiKey: {
			vendor: "workers-ai",
			accountId: "tenantaccount",
			secretRef: "FIXTURE_WORKERS_KEY",
		},
		chatProviders: ["workers-ai"],
		models: { "@cf/openai/gpt-oss-120b": {} },
	}),
	"gateway/fixture": runnerProviderSchema.parse({
		...providerSettings,
		name: "Fixture gateway",
		kind: "gateway",
		gateway: {
			type: "openai-compatible",
			baseUrl: gatewayBase,
			keySecretRef: "FIXTURE_GATEWAY_KEY",
		},
		models: { "verifier-v1": {} },
	}),
};

for (const route of [
	{
		ref: workersRef,
		keyId: "key/workers-ai",
		url: "https://api.cloudflare.com/client/v4/accounts/tenantaccount/ai/v1/chat/completions",
		execution: workersAiKeyExecutionIdentity({
			account: "tenantaccount",
			model: "@cf/openai/gpt-oss-120b",
		}),
		usageMethod: "recordProviderKeyUsage",
	},
	{
		ref: gatewayRef,
		keyId: "gateway/fixture",
		url: `${gatewayBase}/chat/completions`,
		execution: gatewayExecutionIdentity({
			ref: gatewayRef,
			baseUrl: gatewayBase,
			model: "verifier-v1",
		}),
		usageMethod: "recordGatewayUsage",
	},
]) {
	const catalog = organizationModelCatalog(fixtureCatalog, judgeProviders, {
		judge: { modelRef: route.ref },
		tedixCredits: "off",
	});
	const executionId = "cc345678-1234-4123-8123-123456789abc";
	const savedFetch = globalThis.fetch;
	const calls: string[] = [];
	let deny = false;
	const env = {
		...minimalEnv,
		...billedEnv,
		TEDI_JUDGE_MODEL_REF: "azure-openai/not-in-the-catalog",
		AI_GATEWAY_ACCOUNT_ID: "platform-account",
		API_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const request = new Request(input, init);
				const { json } = (await request.json()) as {
					json: {
						execution: { requestModel: string };
						executionId: string;
						organizationId: string;
					};
				};
				assert.equal(json.organizationId, "org");
				if (request.url.endsWith("/authorizeInference")) {
					calls.push("admission");
					assert.equal(
						json.execution.requestModel,
						route.execution.requestModel,
					);
					if (deny)
						return Response.json({
							json: {
								allowed: false,
								code: "provider_key_unavailable",
								message: "The pinned judge credential is unavailable",
								entitlement: null,
							},
						});
					return wireGuardAdmission({
						executionId,
						providerExecution: route.execution,
						providerKeyId: route.keyId,
						providerApiKey: "fixture-tenant-token",
					});
				}
				assert.ok(request.url.endsWith(`/${route.usageMethod}`));
				assert.equal(json.executionId, executionId);
				calls.push("usage receipt");
				return Response.json({ json: { recorded: true } });
			},
		} as Fetcher,
	};
	globalThis.fetch = async (input, init) => {
		calls.push("provider");
		assert.equal(String(input), route.url);
		assert.equal(
			new Headers(init?.headers).get("authorization"),
			"Bearer fixture-tenant-token",
		);
		return Response.json({
			choices: [
				{
					index: 0,
					message: { role: "assistant", content: "Supported" },
					finish_reason: "stop",
				},
			],
			usage: { prompt_tokens: 12, completion_tokens: 2, total_tokens: 14 },
		});
	};
	try {
		const selected = selectConfiguredJudge(
			env,
			metadata,
			fixtureOriginGuard(),
			catalog,
		);
		const invoke = () =>
			generateText({
				model: selected.model,
				prompt: "Fictional evidence",
				maxRetries: 0,
			});
		assert.equal((await invoke()).text, "Supported");
		assert.deepEqual(calls, ["admission", "provider", "usage receipt"]);
		calls.length = 0;
		deny = true;
		await assert.rejects(
			invoke(),
			/The pinned judge credential is unavailable/,
		);
		assert.deepEqual(
			calls,
			["admission"],
			"the judge cannot dispatch or fall back after admission refuses",
		);
	} finally {
		globalThis.fetch = savedFetch;
	}
}

{
	const unavailable = organizationModelCatalog(
		fixtureCatalog,
		{ "key/workers-ai": judgeProviders["key/workers-ai"] },
		{ judge: { modelRef: gatewayRef } },
	);
	assert.throws(
		() => selectConfiguredJudge(azureEnv, undefined, undefined, unavailable),
		/Judge model gateway\/fixture\/verifier-v1 is unavailable/,
	);
	const withEquivalent = {
		...unavailable,
		judge: { modelRef: gatewayRef, equivalentModelRef: workersRef },
	};
	assert.deepEqual(
		selectConfiguredJudge(azureEnv, undefined, undefined, withEquivalent)
			.identity,
		{ provider: "workers-ai", model: "@cf/openai/gpt-oss-120b" },
	);
}

// Each distinct transport must recheck permission after billing.
for (const route of [
	"judge-azure",
	"azure-binding",
	"workers-run",
	"workers-https",
	"workers-binding",
	"auto",
] as const) {
	const savedFetch = globalThis.fetch;
	const sends: string[] = [];
	let active = true;
	const barrier = Promise.withResolvers<void>();
	const started = Promise.withResolvers<void>();
	const wire =
		(transport: string) => async (_input?: unknown, init?: RequestInit) => {
			sends.push(transport);
			assert.ok(!JSON.stringify(init).includes("beforeDispatch"));
			throw new Error("controlled-wire-reached");
		};
	const env = {
		...azureEnv,
		...billedEnv,
		CF_AI_GATEWAY_TOKEN: route === "workers-run" ? undefined : "token",
		CF_WORKERS_AI_TOKEN: route === "workers-run" ? undefined : "token",
		...(route.endsWith("binding")
			? {
					AI_GATEWAY_BINDING_PROVIDERS: route.startsWith("azure")
						? "azure-openai"
						: "workers-ai",
				}
			: {}),
		AI: { fetch: wire("binding fetch"), run: wire("binding run") },
		API_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const body = await new Request(input, init).text();
				assert.ok(!body.includes("beforeDispatch"));
				started.resolve();
				await barrier.promise;
				return wireGuardAdmission();
			},
		},
	};
	globalThis.fetch = wire("https");
	const guard = () => {
		if (!active) throw new Error("revoked");
	};
	const invoke = async (recheck: () => void, signal?: AbortSignal) => {
		const beforeDispatch = fixtureOriginGuard(recheck);
		const chosen =
			route === "judge-azure"
				? selectConfiguredJudge(
						env as never,
						metadata,
						beforeDispatch,
						fixtureCatalog,
					)
				: selectChatModelForTurn(
						env as never,
						{
							modelRef:
								route === "auto"
									? autoRef
									: route === "azure-binding"
										? azureRef
										: workersRef,
						},
						metadata,
						undefined,
						undefined,
						beforeDispatch,
					);
		return generateText({
			model: chosen.model,
			prompt: "fixture",
			maxRetries: 0,
			abortSignal: signal,
		});
	};
	try {
		const pending = invoke(guard);
		await Promise.race([started.promise, pending]);
		assert.deepEqual(sends, []);
		active = false;
		barrier.resolve();
		await assert.rejects(pending, {
			name: "ProviderDispatchGuardError",
			phase: "before_dispatch",
			providerRequestSent: false,
		});
		assert.deepEqual(sends, []);
		active = true;
		await assert.rejects(invoke(guard), /controlled-wire-reached/);
		const expectedTransport =
			route === "workers-run"
				? "binding run"
				: route.endsWith("binding")
					? "binding fetch"
					: "https";
		assert.deepEqual(sends, [expectedTransport], route);
		await assert.rejects(
			invoke(async () => {}),
			{ phase: "before_dispatch" },
		);
		assert.equal(sends.length, 1);
		const cancelled = new AbortController();
		env.API_SERVICE.fetch = async () => {
			cancelled.abort(new Error("cancelled-after-billing"));
			return wireGuardAdmission();
		};
		await assert.rejects(invoke(guard, cancelled.signal));
		assert.equal(
			sends.length,
			1,
			route + " successful billing does not bypass cancellation",
		);
	} finally {
		barrier.resolve();
		globalThis.fetch = savedFetch;
	}
}

// A real SDK retry revisits the final guard after an actual transient provider response.
{
	const saved = globalThis.fetch;
	let active = true,
		sends = 0,
		admissions = 0;
	const env = {
		...azureEnv,
		...billedEnv,
		API_SERVICE: {
			fetch: async () => {
				admissions++;
				return wireGuardAdmission();
			},
		},
	};
	globalThis.fetch = async () => {
		sends++;
		active = false;
		return new Response(JSON.stringify({ error: { message: "temporary" } }), {
			status: 503,
			headers: { "content-type": "application/json" },
		});
	};
	try {
		const selected = selectChatModelForTurn(
			env as never,
			{ modelRef: azureRef },
			metadata,
			undefined,
			undefined,
			fixtureOriginGuard(() => {
				if (!active) throw new Error("revoked-on-retry");
			}),
		);
		await assert.rejects(
			generateText({ model: selected.model, prompt: "fixture", maxRetries: 1 }),
			(error: unknown) => {
				const retry = error as {
					name: string;
					lastError: { phase: string; providerRequestSent: boolean };
					errors: unknown[];
				};
				assert.equal(retry.name, "AI_RetryError");
				assert.equal(retry.lastError.phase, "before_dispatch");
				assert.equal(retry.lastError.providerRequestSent, false);
				assert.equal(retry.errors.length, 2);
				return true;
			},
		);
		assert.equal(sends, 1);
		assert.equal(admissions, 1);
	} finally {
		globalThis.fetch = saved;
	}
}

// Scripted fixture assertion; this is not evidence of a production Durable Object.
function fixtureOriginGuard(recheck: () => void = () => {}) {
	const owner = { ...metadata, objectId: "a".repeat(64) };
	return privateInferenceOriginGuard(
		{
			kind: "unselected_native",
			root: {
				owner,
				objectName: "fixture-root",
				className: "AgentTediDO",
				path: [],
				generation: 0,
			},
			selected: {
				owner,
				className: "AgentTediDO",
				identityName: "fixture-root",
				facetName: null,
				path: [],
				generation: 0,
			},
			configurationHash: "b".repeat(64),
		},
		recheck,
	);
}

// Both adapter versions must re-enter billing/dispatch admission for the fallback.
for (const { primaryRef, fixed, backupRef = "azure-openai/gpt-6-luna" } of [
	{ primaryRef: "azure-openai/gpt-6.1-sol", fixed: false },
	{ primaryRef: "azure-openai/gpt-6.1-sol", fixed: true },
	{ primaryRef: autoRef, fixed: false },
	{
		primaryRef: "azure-openai/gpt-6.1-terra",
		fixed: false,
		backupRef: "workers-ai/@cf/qwen/qwen3.8-27b",
	},
]) {
	const primaryWire = primaryRef.replace(/^azure-openai\//, "");
	const backupWire = backupRef.slice(backupRef.indexOf("/") + 1);
	const saved = globalThis.fetch;
	const requests: string[] = [];
	const receipts: unknown[] = [];
	let admissions = 0;
	globalThis.fetch = async (_input, init) => {
		const body = JSON.parse(String(init?.body)) as {
			model: string;
			reasoning_effort?: string;
		};
		requests.push(body.model);
		if (body.model === "@cf/qwen/qwen3.8-27b") {
			assert.equal(body.reasoning_effort, "low");
			assert.equal(receipts.length, 1);
		}
		if (body.model === primaryWire)
			return new Response(
				JSON.stringify({
					error: {
						message: "out of credits",
						type: "billing_error",
						code: "insufficient_credits",
					},
				}),
				{ status: 402, headers: { "content-type": "application/json" } },
			);
		throw new Error("fallback-wire-reached");
	};
	try {
		const chosen = selectChatModelForTurn(
			{
				...azureEnv,
				...billedEnv,
				CF_WORKERS_AI_TOKEN: "fixture-token",
				API_SERVICE: {
					fetch: async () => {
						admissions++;
						return wireGuardAdmission();
					},
				},
			} as never,
			{ modelRef: primaryRef },
			metadata,
			undefined,
			{
				surface: "chat",
				authority: "ordinary",
				reproducibility: fixed ? "fixed-model-required" : "adaptive",
				sovereignty: "unconstrained",
			},
			fixtureOriginGuard(),
			undefined,
			{
				load: async () => ({
					version: 1,
					maxTransitions: 2,
					ladder: { [primaryRef]: [backupRef] },
				}),
				record: async (step) => {
					receipts.push(step);
				},
			},
		);
		await assert.rejects(
			generateText({
				model: chosen.model,
				prompt: "fictional fixture",
				maxRetries: 0,
			}),
			fixed ? /out of credits/ : /fallback-wire-reached/,
		);
		assert.deepEqual(
			requests,
			fixed ? [primaryWire] : [primaryWire, backupWire],
		);
		assert.equal(receipts.length, fixed ? 0 : 1);
		assert.equal(admissions, fixed ? 1 : 2);
		assert.equal(chosen.identity.model, fixed ? primaryWire : backupWire);
	} finally {
		globalThis.fetch = saved;
	}
}

// No request can invent a deployment through an override or an environment default.
assert.throws(
	() =>
		selectChatModelForTurn(azureEnv, { modelRef: "azure-openai/unregistered" }),
	/chosen model is not available any more/,
);
assert.throws(
	() =>
		selectChatModelForTurn({
			...azureEnv,
			AZURE_CHAT_DEPLOYMENT: "unregistered",
		}),
	/Default model is not configured/,
);
assert.throws(
	() => selectConfiguredChat(azureEnv),
	/Default model is not configured/,
);
