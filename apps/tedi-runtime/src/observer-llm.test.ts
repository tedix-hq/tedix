import {
	modelCatalogEntry,
	modelCatalogConfig,
} from "@tedix/api-contract/test/model-catalog";
const fixtureCatalog = modelCatalogConfig([
	modelCatalogEntry("azure-openai/fixture"),
	modelCatalogEntry("azure-openai/fixture-model"),
	modelCatalogEntry("azure-openai/fixture-observer-default"),
	modelCatalogEntry("azure-openai/gpt-5.6-terra", {}),
	modelCatalogEntry("cloudflare/auto", {}),
	modelCatalogEntry("workers-ai/@cf/openai/gpt-oss-120b", {
		maxOutputTokens: 16000,
	}),
	modelCatalogEntry("azure-openai/fixture-observer", {}),
]);
const observerCompletion = (
	opts: Parameters<typeof configured_observerCompletion>[0],
) => configured_observerCompletion({ ...opts, modelCatalog: fixtureCatalog });
import { privateInferenceOriginGuard } from "./runtime-inference-origin";
import assert from "node:assert/strict";
import { observerCompletion as configured_observerCompletion } from "./observer-llm";

const controller = new AbortController();
let fallbackCalls = 0;
const options = {
	modelRef: "workers-ai/@cf/openai/gpt-oss-120b",
	env: {
		AI: {
			run: async () => {
				fallbackCalls++;
				return { response: "{}" };
			},
		},
	},
	messages: [{ role: "user", content: "Remember my lasting preference." }],
	signal: controller.signal,
};
controller.abort(new Error("learning deadline"));
await assert.rejects(observerCompletion(options as never), /learning deadline/);
assert.equal(
	fallbackCalls,
	0,
	"expired turns never call even a forced fallback provider",
);

const duringAdmission = new AbortController();
await assert.rejects(
	observerCompletion({
		modelRef: "azure-openai/gpt-5.6-terra",
		env: {
			AZURE_OPENAI_RESOURCE: "fixture",
			AZURE_OPENAI_API_VERSION: "2025-01-01",
			AZURE_OBSERVER_DEPLOYMENT: "fixture-model",
			AI_GATEWAY_ACCOUNT_ID: "fixture-account",
			AI_GATEWAY_LLM_ID: "fixture-gateway",
			CF_AI_GATEWAY_TOKEN: "fixture-token",
			SECRETS_MASTER_KEY: "fixture-signing-secret",
			TEDIX_BILLING_SETTLEMENT_MODE: "managed",
			AI: {
				run: async () => {
					fallbackCalls++;
					return { response: "{}" };
				},
			},
			API_SERVICE: {
				fetch: async () => {
					duringAdmission.abort(new Error("learning deadline during request"));
					throw new Error("transport interrupted");
				},
			},
		},
		beforeDispatch: privateCapturedGuard(() => {}, "fixture-org"),
		metadata: {
			orgId: "fixture-org",
			tediId: "fixture-tedi",
			source: "observer:post-turn",
		},
		messages: [{ role: "user", content: "Remember my lasting preference." }],
		signal: duringAdmission.signal,
	} as never),
	/learning deadline during request/,
);
assert.equal(
	fallbackCalls,
	0,
	"cancellation does not become provider failover",
);

const originalFetch = globalThis.fetch;
let azureCalls = 0;
let azureBody = "";
try {
	globalThis.fetch = async (_url, init) => {
		azureCalls++;
		azureBody = String(init?.body ?? "");
		return new Response("provider unavailable", { status: 503 });
	};
	await assert.rejects(
		observerCompletion({
			env: {
				AZURE_OPENAI_RESOURCE: "fixture",
				AZURE_OPENAI_API_VERSION: "test",
				AZURE_OBSERVER_DEPLOYMENT: "fixture",
				AI_GATEWAY_ACCOUNT_ID: "account",
				AI_GATEWAY_LLM_ID: "gateway",
				CF_AI_GATEWAY_TOKEN: "token",
				AI: options.env.AI,
				SECRETS_MASTER_KEY: "fixture-signing-secret",
				TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
				API_SERVICE: {
					fetch: async () =>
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
							},
						}),
				},
			},
			beforeDispatch: privateCapturedGuard(() => {}, "fixture"),
			metadata: { orgId: "fixture", tediId: "fixture-tedi" },
			messages: [{ role: "user", content: "source" }],
		} as never),
		/503/,
	);
	assert.ok(azureCalls > 0);
	assert.match(
		azureBody,
		/Respond with a single JSON object/,
		"json_object mode always names JSON, or Azure returns 400",
	);
	assert.equal(
		fallbackCalls,
		0,
		"provider errors never switch to an unselected provider",
	);
} finally {
	globalThis.fetch = originalFetch;
}

const wireGuardAdmission = () =>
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
		},
	});

function privateCapturedGuard(recheck: () => void, orgId = "org"): () => void {
	const owner = {
		orgId,
		tediId: "fixture-tedi",
		objectId: "a".repeat(64),
	};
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
// Real adapter and service-bound billing, with no provider or financial writes.
for (const route of [
	"azure-https",
	"azure-binding",
	"workers-run",
	"workers-https",
	"workers-binding",
	"auto",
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
	const invoke = async (guard: () => void, signal?: AbortSignal) => {
		return observerCompletion({
			env: env as never,
			modelRef: route.startsWith("workers")
				? "workers-ai/@cf/openai/gpt-oss-120b"
				: route === "auto"
					? "cloudflare/auto"
					: "azure-openai/gpt-5.6-terra",
			metadata: { orgId: "org", tediId: "fixture-tedi" },
			messages: [{ role: "user", content: "fixture" }],
			beforeDispatch: guard,
			signal,
		});
	};
	try {
		const pending = invoke(privateCapturedGuard(guard));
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
		await assert.rejects(
			invoke(privateCapturedGuard(guard)),
			/controlled-wire-reached/,
		);
		assert.equal(sends, 1, route + " positive adapter reaches selected wire");
		active = false;
		await assert.rejects(invoke(privateCapturedGuard(guard)), {
			phase: "before_dispatch",
		});
		assert.equal(sends, 1);
		await assert.rejects(invoke(privateCapturedGuard(async () => {})), {
			phase: "before_dispatch",
		});
		assert.equal(sends, 1);
		const cancelled = new AbortController();
		env.API_SERVICE.fetch = async () => {
			admissions++;
			cancelled.abort(new Error("cancelled-after-billing"));
			return wireGuardAdmission();
		};
		active = true;
		await assert.rejects(invoke(privateCapturedGuard(guard), cancelled.signal));
		assert.equal(
			sends,
			1,
			route + " successful billing does not bypass cancellation",
		);
		assert.ok(admissions >= 3);
		// A future API receipt cannot extend the original capture, even through Auto Router.
		const originalNow = Date.now,
			time = originalNow();
		Date.now = () => time;
		const expiredGuard = privateCapturedGuard(guard);
		env.API_SERVICE.fetch = async () => {
			admissions++;
			Date.now = () => time + 600_001;
			return wireGuardAdmission();
		};
		try {
			await assert.rejects(invoke(expiredGuard), { phase: "before_dispatch" });
			assert.equal(sends, 1);
		} finally {
			Date.now = originalNow;
		}
	} finally {
		globalThis.fetch = savedFetch;
	}
}

// Without a catalog default or an organization-owned model, an unset observer
// ref uses the legacy Azure deployment.
{
	const savedFetch = globalThis.fetch;
	const urls: string[] = [];
	let workersCalls = 0;
	try {
		globalThis.fetch = async (input: RequestInfo | URL) => {
			urls.push(String(input instanceof Request ? input.url : input));
			return Response.json({
				choices: [{ message: { content: '{"observations":[]}' } }],
			});
		};
		const callOptions = {
			modelRef: null,
			env: {
				AZURE_OPENAI_RESOURCE: "fixture",
				AZURE_OPENAI_API_VERSION: "test",
				AZURE_OBSERVER_DEPLOYMENT: "fixture-observer-default",
				AI_GATEWAY_ACCOUNT_ID: "account",
				AI_GATEWAY_LLM_ID: "gateway",
				CF_AI_GATEWAY_TOKEN: "token",
				TEDI_AI_REQUEST_TIMEOUT_MS: "5000",
				SECRETS_MASTER_KEY: "fixture-signing-secret",
				TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
				AI: {
					run: async () => {
						workersCalls++;
						return { response: "{}" };
					},
					fetch: async () => {
						workersCalls++;
						return Response.json({});
					},
				},
				API_SERVICE: { fetch: async () => wireGuardAdmission() },
			},
			beforeDispatch: privateCapturedGuard(() => {}, "fixture"),
			metadata: { orgId: "fixture", tediId: "fixture-tedi" },
			messages: [{ role: "user", content: "source" }],
		} as never;
		const result = await observerCompletion(callOptions);
		assert.equal(result, '{"observations":[]}');
		assert.equal(workersCalls, 0, "no Workers AI / Auto Router call");
		assert.ok(
			urls.some((url) => url.includes("fixture-observer-default")),
			`Azure env default deployment was called: ${urls.join(", ")}`,
		);

		const errorChunk = new TextEncoder().encode("x".repeat(3000));
		let cancelled = false;
		globalThis.fetch = async () =>
			new Response(
				new ReadableStream(
					{
						start(stream) {
							stream.enqueue(errorChunk);
						},
						pull(stream) {
							stream.close();
						},
						cancel() {
							cancelled = true;
						},
					},
					{ highWaterMark: 0 },
				),
				{ status: 503, statusText: "Unavailable" },
			);
		await assert.rejects(observerCompletion(callOptions), {
			message: `Azure OpenAI observer fixture-observer-default: 503 Unavailable — ${"x".repeat(2000)}`,
		});
		assert.ok(cancelled, "truncated error body is cancelled");

		// Azure's fast `server_error` 500 is repeated; a request error is not.
		let sends = 0;
		globalThis.fetch = async () =>
			++sends === 1
				? new Response('{"error":{"type":"server_error"}}', { status: 500 })
				: Response.json({
						choices: [{ message: { content: '{"observations":[]}' } }],
					});
		assert.equal(await observerCompletion(callOptions), '{"observations":[]}');
		assert.equal(sends, 2, "transient Azure 500 is sent again");
		sends = 0;
		globalThis.fetch = async () => {
			sends++;
			return new Response("bad request", { status: 400 });
		};
		await assert.rejects(observerCompletion(callOptions), /: 400 /);
		assert.equal(sends, 1, "a rejected request is not repeated");

		globalThis.fetch = async (_input, init) => {
			const signal = init?.signal;
			assert.ok(signal, "observer supplies a deadline without a caller signal");
			return new Promise((_, reject) => {
				const watchdog = setTimeout(
					() => reject(new Error("Configured observer deadline did not fire")),
					6500,
				);
				signal.addEventListener(
					"abort",
					() => {
						clearTimeout(watchdog);
						reject(signal.reason);
					},
					{ once: true },
				);
			});
		};
		await assert.rejects(observerCompletion(callOptions), {
			name: "TimeoutError",
		});
	} finally {
		globalThis.fetch = savedFetch;
	}
}

// Regional credentials must never be forwarded to a redirect target.
{
	const savedFetch = globalThis.fetch;
	let status = 200,
		sends = 0;
	const env = {
		AZURE_OPENAI_RESOURCE: "fixture",
		AZURE_OPENAI_API_VERSION: "test",
		AZURE_OBSERVER_DEPLOYMENT: "gpt-5.6-terra",
		AI_GATEWAY_ACCOUNT_ID: "account",
		AI_GATEWAY_LLM_ID: "gateway",
		CF_AI_GATEWAY_TOKEN: "token",
		SECRETS_MASTER_KEY: "fixture-signing-secret",
		TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
		API_SERVICE: {
			fetch: async () => {
				const response = (await wireGuardAdmission().json()) as {
					json: Record<string, unknown>;
				};
				response.json.providerApiKey = "fictional-regional-key";
				response.json.providerExecution = {
					provider: "azure-openai",
					requestModel: "gpt-5.6-terra",
					deployment: "gpt-5.6-terra",
					providerResource: "fixture-eu",
					providerOrigin: "https://fixture-eu.openai.azure.com",
					gatewayAccountId: "account",
					gatewayId: "gateway",
					transportKind: "gateway-https",
					apiKind: "azure-chat",
				};
				return Response.json(response);
			},
		},
	};
	globalThis.fetch = async (input, init) => {
		sends++;
		const request = new Request(input, init);
		assert.equal(request.redirect, "manual");
		assert.equal(request.headers.get("api-key"), "fictional-regional-key");
		assert.ok(request.url.includes("fixture-eu"));
		return status === 200
			? Response.json({ choices: [{ message: { content: "ok" } }] })
			: new Response(null, {
					status,
					headers: { location: "https://elsewhere.example/model" },
				});
	};
	try {
		const invoke = () =>
			observerCompletion({
				env: env as never,
				modelRef: "azure-openai/gpt-5.6-terra",
				metadata: { orgId: "org", tediId: "fixture-tedi" },
				messages: [{ role: "user", content: "json" }],
				beforeDispatch: privateCapturedGuard(() => {}),
			});
		assert.equal(await invoke(), "ok");
		for (status = 300; status < 400; status++) {
			const before = sends;
			await assert.rejects(invoke(), new RegExp(String(status)));
			assert.equal(sends, before + 1);
		}
	} finally {
		globalThis.fetch = savedFetch;
	}
}

// The Azure observer send carries the admitted governed rate, or no override.
for (const providerRate of [
	{
		rateVersionId: "rate-terra",
		inputMicrousdPerMillion: 1_250_000,
		outputMicrousdPerMillion: 10_000_000,
		cacheReadMicrousdPerMillion: 125_000,
		cacheWriteMicrousdPerMillion: 1_250_000,
	},
	undefined,
]) {
	const savedFetch = globalThis.fetch;
	let customCost: string | null | undefined;
	const env = {
		AZURE_OPENAI_RESOURCE: "fixture",
		AZURE_OPENAI_API_VERSION: "test",
		AZURE_OBSERVER_DEPLOYMENT: "gpt-5.6-terra",
		AI_GATEWAY_ACCOUNT_ID: "account",
		AI_GATEWAY_LLM_ID: "gateway",
		CF_AI_GATEWAY_TOKEN: "token",
		SECRETS_MASTER_KEY: "fixture-signing-secret",
		TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
		API_SERVICE: {
			fetch: async () => {
				const response = (await wireGuardAdmission().json()) as {
					json: Record<string, unknown>;
				};
				if (providerRate) response.json.providerRate = providerRate;
				return Response.json(response);
			},
		},
	};
	globalThis.fetch = async (input, init) => {
		customCost = new Request(input, init).headers.get("cf-aig-custom-cost");
		return Response.json({ choices: [{ message: { content: "ok" } }] });
	};
	try {
		assert.equal(
			await observerCompletion({
				env: env as never,
				modelRef: "azure-openai/gpt-5.6-terra",
				metadata: { orgId: "org", tediId: "fixture-tedi" },
				messages: [{ role: "user", content: "json" }],
				beforeDispatch: privateCapturedGuard(() => {}),
			}),
			"ok",
		);
		if (providerRate)
			assert.deepEqual(JSON.parse(customCost!), {
				per_token_in: 0.00000125,
				per_token_out: 0.00001,
				per_cache_read_token: 0.000000125,
				per_cache_write_token: 0,
			});
		else assert.equal(customCost, null);
	} finally {
		globalThis.fetch = savedFetch;
	}
}

// A catalog on the organization's own key or gateway works without an Azure
// deployment. An explicitly requested provider with no route fails before send.
for (const [ref, expectedWire] of [
	["anthropic/claude-fixture", "/anthropic/"],
	["gateway/fixture-gw/fixture-model", "https://gateway.example.test/v1"],
	["google-vertex/fixture-model", null],
] as const) {
	const savedFetch = globalThis.fetch;
	const wires: string[] = [];
	const admitted: string[] = [];
	const wire = async (input: RequestInfo | URL, init?: RequestInit) => {
		wires.push(new Request(input, init).url);
		throw new Error("controlled-wire-reached");
	};
	globalThis.fetch = wire as typeof fetch;
	try {
		const call = configured_observerCompletion({
			env: {
				AZURE_OPENAI_RESOURCE: "fixture",
				AZURE_OPENAI_API_VERSION: "test",
				AI_GATEWAY_ACCOUNT_ID: "account",
				AI_GATEWAY_LLM_ID: "gateway",
				CF_AI_GATEWAY_TOKEN: "token",
				SECRETS_MASTER_KEY: "fixture-signing-secret",
				TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
				AI: { fetch: wire, run: wire },
				API_SERVICE: {
					fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
						const body = await new Request(input, init).text();
						admitted.push(body);
						const request = JSON.parse(body) as {
							json?: { execution?: unknown };
							execution?: unknown;
						};
						const response = (await wireGuardAdmission().json()) as {
							json: Record<string, unknown>;
						};
						response.json.providerExecution =
							request.json?.execution ?? request.execution;
						response.json.tenantPaid = true;
						response.json.providerApiKey = "fictional-org-key";
						response.json.providerKeyId =
							"22222222-2222-4222-8222-222222222222";
						return Response.json(response);
					},
				},
			} as never,
			modelRef: expectedWire === null ? ref : undefined,
			modelCatalog: modelCatalogConfig([
				modelCatalogEntry("cloudflare/auto"),
				modelCatalogEntry(ref, {
					payer: "tenant",
					...(ref.startsWith("gateway/")
						? { gatewayBaseUrl: "https://gateway.example.test/v1" }
						: {}),
				}),
			]),
			metadata: { orgId: "org", tediId: "fixture-tedi" },
			messages: [{ role: "user", content: "fixture" }],
			beforeDispatch: privateCapturedGuard(() => {}),
		});
		if (expectedWire === null) {
			await assert.rejects(call, /Unsupported model route/);
			assert.equal(admitted.length, 0, `${ref} is never admitted`);
		} else {
			await assert.rejects(call, /controlled-wire-reached/);
			assert.ok(
				wires.some((url) => url.includes(expectedWire)),
				`${ref} reached its own route: ${wires.join(", ")}`,
			);
			assert.ok(admitted.some((body) => body.includes(ref.split("/").pop()!)));
		}
		assert.ok(
			!wires.some((url) => /azure|fixture-observer-default/.test(url)),
			`${ref} never reaches platform Azure: ${wires.join(", ")}`,
		);
	} finally {
		globalThis.fetch = savedFetch;
	}
}
