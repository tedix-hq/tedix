import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
import {
	gatewayExecutionIdentity,
	workersAiKeyChatUrl,
	workersAiKeyExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { runnerProviderSchema } from "@tedix/api-contract/schemas/runner-providers";
import { organizationModelCatalog } from "@tedix/api-contract/utils/runner-providers";
const fixtureCatalog = modelCatalogConfig([
	modelCatalogEntry("azure-openai/gpt-5.6-terra", {}),
	modelCatalogEntry("azure-openai/gpt-6.1-terra", {}),
	modelCatalogEntry("workers-ai/@cf/qwen/qwen3.8-27b", {}),
	modelCatalogEntry("azure-openai/gpt-6-luna", {}),
	modelCatalogEntry("azure-openai/gpt-6.1-sol", {
		reasoningEfforts: ["low", "medium", "high", "xhigh", "max"],
	}),
	modelCatalogEntry("cloudflare/auto", {}),
	modelCatalogEntry("workers-ai/@cf/openai/gpt-oss-120b", {
		maxOutputTokens: 16000,
	}),
	modelCatalogEntry("azure-openai/default-chat", {}),
	modelCatalogEntry("aws-bedrock/anthropic.claude-opus-5-5", {}),
]);
const selectChatModelForTurn = (
	...args: Parameters<typeof configured_selectChatModelForTurn>
) => {
	const values = [...args];
	values[8] ??= fixtureCatalog;
	return configured_selectChatModelForTurn(
		...(values as Parameters<typeof configured_selectChatModelForTurn>),
	);
};
const selectJudgeModelForTurn = (
	...args: Parameters<typeof configured_selectJudgeModelForTurn>
) => {
	const values = [...args];
	values[3] ??= fixtureCatalog;
	return configured_selectJudgeModelForTurn(
		...(values as Parameters<typeof configured_selectJudgeModelForTurn>),
	);
};
import { privateInferenceOriginGuard } from "./runtime-inference-origin";
import assert from "node:assert/strict";
import {
	selectChatModelForTurn as configured_selectChatModelForTurn,
	selectJudgeModelForTurn as configured_selectJudgeModelForTurn,
} from "./turn-model-selection";
import type { AzureChatEnv } from "./llm";
import { resolveModelRoute } from "./model-route";

const azureEnv: AzureChatEnv = {
	AZURE_OPENAI_API_VERSION: "test",
	AZURE_CHAT_DEPLOYMENT: "default-chat",
	AZURE_OPENAI_RESOURCE: "test-resource",
	AI_GATEWAY_ACCOUNT_ID: "test-account",
	AI_GATEWAY_LLM_ID: "test-gateway",
	CF_AI_GATEWAY_TOKEN: "test-token",
	TEDI_JUDGE_MODEL_REF: "azure-openai/gpt-5.6-terra",
};

for (const key of ["AI_GATEWAY_ACCOUNT_ID", "AI_GATEWAY_LLM_ID"] as const) {
	for (const value of [undefined, "", " \t"]) {
		assert.throws(
			() => resolveModelRoute({ ...azureEnv, [key]: value }, "cloudflare/auto"),
			{ name: "CloudflareAutoConfigurationError", message: new RegExp(key) },
		);
	}
}

const selected = selectJudgeModelForTurn(azureEnv);
assert.deepEqual(
	selected.identity,
	{ provider: "azure-openai", model: "gpt-5.6-terra" },
	"the judge pin must override the ordinary chat selection",
);

const bedrockRef = "aws-bedrock/anthropic.claude-opus-5-5";
{
	const env = { ...azureEnv, TEDI_AI_REQUEST_TIMEOUT_MS: "1000" };
	const route = resolveModelRoute(env, bedrockRef);
	assert.equal(Object.isFrozen(route.environment), true);
	env.TEDI_AI_REQUEST_TIMEOUT_MS = "2000";
	assert.equal(route.environment.TEDI_AI_REQUEST_TIMEOUT_MS, "1000");
}

// An organization's own key brings its AWS account and region, so the
// platform's own Bedrock settings are not needed to route the turn.
const bedrockChat = selectChatModelForTurn(azureEnv, { modelRef: bedrockRef });
assert.deepEqual(bedrockChat.identity, {
	provider: "aws-bedrock",
	model: "anthropic.claude-opus-5-5",
});
assert.deepEqual(
	selectChatModelForTurn(
		{ AZURE_CHAT_DEPLOYMENT: "default-chat", AZURE_OPENAI_API_VERSION: "test" },
		{ modelRef: bedrockRef },
	).identity,
	bedrockChat.identity,
);

const quickChat = selectChatModelForTurn(
	{ ...azureEnv, AI: {} } as AzureChatEnv,
	{
		modelRef: "workers-ai/@cf/openai/gpt-oss-120b",
	},
);
assert.deepEqual(quickChat.identity, {
	provider: "workers-ai",
	model: "@cf/openai/gpt-oss-120b",
});

const fixedFallback = selectChatModelForTurn(azureEnv, {
	modelRef: "cloudflare/auto",
});
assert.deepEqual(
	fixedFallback.identity,
	{ provider: "workers-ai", model: "cloudflare/auto" },
	"authorized Auto selection applies to parent/operator turns without utility classification",
);
const adaptiveCron = selectChatModelForTurn(
	azureEnv,
	{ modelRef: "cloudflare/auto" },
	{ orgId: "org", source: "cron:objective-review" },
	undefined,
	{
		surface: "cron",
		authority: "ordinary",
		reproducibility: "adaptive",
		sovereignty: "unconstrained",
	},
);
assert.deepEqual(adaptiveCron.identity, {
	provider: "workers-ai",
	model: "cloudflare/auto",
});
assert.equal(
	(adaptiveCron.model as { provider: string }).provider,
	"cloudflare-auto",
);

assert.throws(
	() =>
		selectJudgeModelForTurn({
			...azureEnv,
			TEDI_JUDGE_MODEL_REF: "azure-openai/not-in-the-catalog",
		}),
	/Judge model azure-openai\/not-in-the-catalog is unavailable/,
	"a typoed verifier pin must fail closed instead of selecting the chat default",
);

assert.notEqual(typeof selected.model, "string");
assert.equal(
	(selected.model as { provider: string }).provider,
	"azure.responses",
);
const primary = selectChatModelForTurn(azureEnv, {
	modelRef: "azure-openai/gpt-5.6-terra",
});
assert.equal(
	(primary.model as { provider: string }).provider,
	"azure.responses",
);
assert.equal((primary.model as { modelId: string }).modelId, "gpt-5.6-terra");

assert.throws(
	() =>
		selectChatModelForTurn(
			azureEnv,
			{ modelRef: "cloudflare/auto" },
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
	selectJudgeModelForTurn({ ...azureEnv, TEDI_JUDGE_MODEL_REF: undefined })
		.identity.model,
	"cloudflare/auto",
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
const { generateText } = await import("ai");

const workersRef = "workers-ai/@cf/openai/gpt-oss-120b";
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
		execution: workersAiKeyExecutionIdentity({
			account: "tenantaccount",
			model: "@cf/openai/gpt-oss-120b",
		}),
		usageMethod: "recordProviderKeyUsage",
	},
	{
		ref: gatewayRef,
		keyId: "gateway/fixture",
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
	assert.equal(
		catalog.entries.find((entry) => entry.ref === route.ref)?.payer,
		"tenant",
	);
	const ownKey = route.keyId.startsWith("key/");
	const executionId = "cc345678-1234-4123-8123-123456789abc";
	const savedFetch = globalThis.fetch;
	const calls: string[] = [];
	let deny = false;
	const env = {
		AZURE_OPENAI_API_VERSION: "test",
		AZURE_CHAT_DEPLOYMENT: "default-chat",
		TEDI_JUDGE_MODEL_REF: "azure-openai/not-in-the-catalog",
		...(ownKey ? { AI_GATEWAY_ACCOUNT_ID: "platform-account" } : {}),
		SECRETS_MASTER_KEY: "fixture-signing-secret",
		TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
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
		assert.deepEqual(calls, ["admission"]);
		calls.push("provider");
		assert.equal(
			String(input),
			ownKey
				? workersAiKeyChatUrl(route.execution)
				: `${gatewayBase}/chat/completions`,
		);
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
		const selected = selectJudgeModelForTurn(
			env,
			{ orgId: "org", tediId: "fixture-tedi" },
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
		() => selectJudgeModelForTurn(azureEnv, undefined, undefined, unavailable),
		/Judge model gateway\/fixture\/verifier-v1 is unavailable/,
	);
	const withEquivalent = {
		...unavailable,
		judge: { modelRef: gatewayRef, equivalentModelRef: workersRef },
	};
	assert.deepEqual(
		selectJudgeModelForTurn(azureEnv, undefined, undefined, withEquivalent)
			.identity,
		{ provider: "workers-ai", model: "@cf/openai/gpt-oss-120b" },
	);
}

// Real adapter and service-bound billing, with no provider or financial writes.
for (const route of [
	"azure-https",
	"azure-binding",
	"workers-run",
	"workers-https",
	"workers-binding",
	"auto",
	"judge-azure",
	"judge-workers",
] as const) {
	const savedFetch = globalThis.fetch;
	let sends = 0,
		admissions = 0,
		active = true,
		release!: () => void,
		entered!: () => void;
	const barrier = new Promise<void>((r) => {
		release = r;
	});
	const started = new Promise<void>((r) => {
		entered = r;
	});
	const wire = async (_input?: unknown, init?: RequestInit) => {
		sends++;
		assert.ok(!JSON.stringify(init).includes("beforeDispatch"));
		throw new Error("controlled-wire-reached");
	};
	const env = {
		AZURE_OPENAI_RESOURCE: "fixture",
		AZURE_OPENAI_API_VERSION: "test",
		AZURE_CHAT_DEPLOYMENT: "gpt-5.6-terra",
		AZURE_OBSERVER_DEPLOYMENT: "gpt-5.6-terra",
		AI_GATEWAY_ACCOUNT_ID: "account",
		AI_GATEWAY_LLM_ID: "gateway",
		SECRETS_MASTER_KEY: "fixture-signing-secret",
		TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
		...(route !== "workers-run"
			? { CF_AI_GATEWAY_TOKEN: "token", CF_WORKERS_AI_TOKEN: "token" }
			: {}),
		...(route.endsWith("binding")
			? {
					AI_GATEWAY_BINDING_PROVIDERS: route.startsWith("azure")
						? "azure-openai"
						: "workers-ai",
				}
			: {}),
		AI: { fetch: wire, run: wire },
		API_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const body = await new Request(input, init).text();
				assert.ok(!body.includes("beforeDispatch"));
				admissions++;
				entered();
				await barrier;
				return wireGuardAdmission();
			},
		},
	};
	globalThis.fetch = wire;
	const guard = () => {
		if (!active) throw new Error("revoked");
	};
	const invoke = async (recheck: () => void, signal?: AbortSignal) => {
		const guard = fixtureOriginGuard("org", recheck);
		const chosen = route.startsWith("judge")
			? selectJudgeModelForTurn(
					{
						...env,
						TEDI_JUDGE_MODEL_REF:
							route === "judge-workers"
								? "workers-ai/@cf/openai/gpt-oss-120b"
								: "azure-openai/gpt-5.6-terra",
					} as never,
					{ orgId: "org", tediId: "fixture-tedi" },
					guard,
				)
			: selectChatModelForTurn(
					env as never,
					{
						modelRef: route.startsWith("workers")
							? "workers-ai/@cf/openai/gpt-oss-120b"
							: route === "auto"
								? "cloudflare/auto"
								: "azure-openai/gpt-5.6-terra",
					},
					{ orgId: "org", tediId: "fixture-tedi" },
					undefined,
					undefined,
					guard,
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
		await started;
		assert.equal(sends, 0);
		active = false;
		release();
		await assert.rejects(pending, {
			name: "ProviderDispatchGuardError",
			phase: "before_dispatch",
			providerRequestSent: false,
		});
		assert.equal(sends, 0);
		active = true;
		await assert.rejects(invoke(guard), /controlled-wire-reached/);
		assert.equal(sends, 1, route + " positive adapter reaches selected wire");
		active = false;
		await assert.rejects(invoke(guard), { phase: "before_dispatch" });
		assert.equal(sends, 1);
		await assert.rejects(
			invoke(async () => {}),
			{ phase: "before_dispatch" },
		);
		assert.equal(sends, 1);
		const cancelled = new AbortController();
		env.API_SERVICE.fetch = async () => {
			admissions++;
			cancelled.abort(new Error("cancelled-after-billing"));
			return wireGuardAdmission();
		};
		active = true;
		await assert.rejects(invoke(guard, cancelled.signal));
		assert.equal(
			sends,
			1,
			route + " successful billing does not bypass cancellation",
		);
		assert.ok(admissions >= 3);
	} finally {
		globalThis.fetch = savedFetch;
	}
}

// A real SDK retry revisits the final guard after an actual transient provider response.
{
	const saved = globalThis.fetch;
	let active = true,
		sends = 0,
		checks = 0,
		admissions = 0;
	const env = {
		...azureEnv,
		API_SERVICE: {
			fetch: async () => {
				admissions++;
				return wireGuardAdmission();
			},
		},
		SECRETS_MASTER_KEY: "fixture-signing-secret",
		TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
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
			{ modelRef: "azure-openai/gpt-5.6-terra" },
			{ orgId: "org", tediId: "fixture-tedi" },
			undefined,
			undefined,
			fixtureOriginGuard("org", () => {
				checks++;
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
		assert.ok(checks >= 2);
		assert.equal(admissions, 1);
	} finally {
		globalThis.fetch = saved;
	}
}

// Scripted fixture assertion; this is not evidence of a production Durable Object.
function fixtureOriginGuard(orgId = "org", recheck: () => void = () => {}) {
	const owner = { orgId, tediId: "fixture-tedi", objectId: "a".repeat(64) };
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
	{ primaryRef: "cloudflare/auto", fixed: false },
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
				CF_WORKERS_AI_TOKEN: "fixture-token",
				API_SERVICE: {
					fetch: async () => {
						admissions++;
						return wireGuardAdmission();
					},
				},
				SECRETS_MASTER_KEY: "fixture-signing-secret",
				TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
			} as never,
			{ modelRef: primaryRef },
			{ orgId: "org", tediId: "fixture-tedi" },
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
		configured_selectChatModelForTurn(
			azureEnv,
			{ modelRef: "azure-openai/unregistered" },
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fixtureCatalog,
		),
	/not configured/,
);
assert.throws(
	() =>
		configured_selectChatModelForTurn(
			{ ...azureEnv, AZURE_CHAT_DEPLOYMENT: "unregistered" },
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			undefined,
			fixtureCatalog,
		),
	/not configured/,
);
assert.throws(
	() => configured_selectChatModelForTurn(azureEnv),
	/not configured/,
);
