import assert from "node:assert/strict";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import {
	observerCompletion,
	type ConfiguredObserverCallOptions,
	type ObserverEnv,
} from "./observer-llm";
import { privateInferenceOriginGuard } from "./runtime-inference-origin";

const azureRef = "azure-openai/gpt-5.6-terra";
const workersRef = "workers-ai/@cf/openai/gpt-oss-120b";
const autoRef = "cloudflare/auto";
const legacyDeployment = "fixture-observer-default";
const catalog = modelCatalogConfig([
	modelCatalogEntry(azureRef),
	modelCatalogEntry(workersRef, { maxOutputTokens: 16000 }),
	modelCatalogEntry(autoRef),
	modelCatalogEntry(`azure-openai/${legacyDeployment}`),
]);

function admission(overrides: Record<string, unknown> = {}) {
	return Response.json({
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
}

function capturedGuard(recheck: () => void = () => {}) {
	const owner = {
		orgId: "org",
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

const allowingBilling = {
	fetch: async () => admission(),
	connect: () => assert.fail("unexpected billing socket"),
};

function options(
	env: Partial<Omit<ObserverEnv, "AI" | "API_SERVICE">> & {
		AI?: { fetch: typeof fetch; run: Ai["run"] };
		API_SERVICE?: Pick<NonNullable<ObserverEnv["API_SERVICE"]>, "fetch">;
	} = {},
	overrides: Partial<Omit<ConfiguredObserverCallOptions, "env">> = {},
): ConfiguredObserverCallOptions {
	return {
		modelRef: azureRef,
		modelCatalog: catalog,
		metadata: { orgId: "org", tediId: "fixture-tedi" },
		messages: [{ role: "user", content: "Remember my lasting preference." }],
		beforeDispatch: capturedGuard(),
		...overrides,
		env: {
			AZURE_OPENAI_RESOURCE: "fixture",
			AZURE_OPENAI_API_VERSION: "test",
			AZURE_CHAT_DEPLOYMENT: "gpt-5.6-terra",
			AZURE_OBSERVER_DEPLOYMENT: "gpt-5.6-terra",
			AI_GATEWAY_ACCOUNT_ID: "account",
			AI_GATEWAY_LLM_ID: "gateway",
			CF_AI_GATEWAY_TOKEN: "token",
			CF_WORKERS_AI_TOKEN: "token",
			SECRETS_MASTER_KEY: "fixture-signing-secret",
			TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
			API_SERVICE: allowingBilling,
			...env,
		} as ObserverEnv,
	};
}

const completion = '{"observations":[]}';
const azureResponse = () =>
	Response.json({ choices: [{ message: { content: completion } }] });
const unexpectedSend = async () => assert.fail("unexpected provider send");
const noWorkersSend = { fetch: unexpectedSend, run: unexpectedSend };
const originalFetch = globalThis.fetch;

try {
	// An expired caller must not reach either billing or the selected provider.
	let cancelledSends = 0;
	const sendAfterCancellation = async () => {
		cancelledSends++;
		return unexpectedSend();
	};
	const cancelledAi = {
		run: sendAfterCancellation,
		fetch: sendAfterCancellation,
	};
	globalThis.fetch = sendAfterCancellation;
	const deadline = new Error("learning deadline");
	await assert.rejects(
		observerCompletion(
			options(
				{ AI: cancelledAi, API_SERVICE: { fetch: sendAfterCancellation } },
				{ modelRef: workersRef, signal: AbortSignal.abort(deadline) },
			),
		),
		(error) => error === deadline,
	);

	// Cancellation during admission wins over both a receipt and a transport error.
	for (const admissionFails of [false, true]) {
		const controller = new AbortController();
		await assert.rejects(
			observerCompletion(
				options(
					{
						AI: cancelledAi,
						API_SERVICE: {
							fetch: async () => {
								controller.abort(deadline);
								if (admissionFails) throw new Error("transport interrupted");
								return admission();
							},
						},
					},
					{ signal: controller.signal },
				),
			),
			(error) => error === deadline,
		);
	}
	assert.equal(
		cancelledSends,
		0,
		"cancellation must not become a provider send",
	);

	// Each transport must recheck the captured origin after billing, before send.
	for (const [route, modelRef, transport, bindingProvider] of [
		["Azure HTTPS", azureRef, "https", undefined],
		["Azure binding", azureRef, "binding", "azure-openai"],
		["Workers AI run", workersRef, "run", undefined],
		["Workers AI HTTPS", workersRef, "https", undefined],
		["Workers AI binding", workersRef, "binding", "workers-ai"],
		["Auto Router", autoRef, "https", undefined],
	] as const) {
		const sends: string[] = [];
		const wire = (channel: string) => async () => {
			sends.push(channel);
			throw new Error("controlled-wire-reached");
		};
		globalThis.fetch = wire("https");
		let active = true;
		const call = options(
			{
				CF_AI_GATEWAY_TOKEN: transport === "run" ? undefined : "token",
				CF_WORKERS_AI_TOKEN: transport === "run" ? undefined : "token",
				AI_GATEWAY_BINDING_PROVIDERS: bindingProvider,
				AI: { fetch: wire("binding"), run: wire("run") },
				API_SERVICE: {
					fetch: async (input, init) => {
						const body = await new Request(input, init).text();
						assert.ok(!body.includes("beforeDispatch"));
						active = false;
						return admission();
					},
				},
			},
			{
				modelRef,
				beforeDispatch: capturedGuard(() => {
					if (!active) throw new Error("revoked");
				}),
			},
		);
		await assert.rejects(observerCompletion(call), {
			name: "ProviderDispatchGuardError",
			phase: "before_dispatch",
			providerRequestSent: false,
		});
		assert.deepEqual(sends, [], route);

		active = true;
		call.env.API_SERVICE = allowingBilling;
		await assert.rejects(observerCompletion(call), /controlled-wire-reached/);
		assert.deepEqual(sends, [transport], route);
	}

	// An async recheck cannot authorize a send; a fresh receipt cannot extend an
	// expired capture, even through Auto Router.
	const guardError = { name: "ProviderDispatchGuardError" };
	globalThis.fetch = unexpectedSend;
	await assert.rejects(
		observerCompletion(
			options({}, { beforeDispatch: capturedGuard(async () => {}) }),
		),
		guardError,
	);
	const originalNow = Date.now;
	const capturedAt = originalNow();
	Date.now = () => capturedAt;
	try {
		await assert.rejects(
			observerCompletion(
				options(
					{
						API_SERVICE: {
							fetch: async () => {
								Date.now = () => capturedAt + 600_001;
								return admission();
							},
						},
					},
					{ modelRef: autoRef },
				),
			),
			guardError,
		);
	} finally {
		Date.now = originalNow;
	}

	// The legacy Azure default handles JSON prompts and retries a transient
	// response; the observer still returns the extracted completion text.
	const legacyCall = options(
		{
			AZURE_OBSERVER_DEPLOYMENT: legacyDeployment,
			TEDI_AI_REQUEST_TIMEOUT_MS: "5000",
			AI: noWorkersSend,
		},
		{ modelRef: null },
	);
	let sends = 0;
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		assert.ok(request.url.includes(legacyDeployment));
		const payload = (await request.json()) as {
			messages: Array<{ content: string }>;
		};
		assert.ok(payload.messages.some(({ content }) => /json/i.test(content)));
		return ++sends === 1
			? new Response("unavailable", { status: 500 })
			: azureResponse();
	};
	assert.equal(await observerCompletion(legacyCall), completion);
	assert.equal(sends, 2);

	sends = 0;
	globalThis.fetch = async () => {
		sends++;
		return new Response("bad request", { status: 400 });
	};
	await assert.rejects(observerCompletion(legacyCall), /: 400 /);
	assert.equal(sends, 1, "a rejected request is not repeated");

	sends = 0;
	let errorBodyCancelled = false;
	globalThis.fetch = async () => {
		sends++;
		return new Response(
			new ReadableStream(
				{
					start(stream) {
						stream.enqueue(new TextEncoder().encode("x".repeat(3000)));
					},
					cancel() {
						errorBodyCancelled = true;
					},
				},
				{ highWaterMark: 0 },
			),
			{ status: 503, statusText: "Unavailable" },
		);
	};
	await assert.rejects(observerCompletion(legacyCall), {
		message: `Azure OpenAI observer ${legacyDeployment}: 503 Unavailable — ${"x".repeat(2000)}`,
	});
	assert.equal(
		sends,
		3,
		"persistent provider errors exhaust a bounded retry budget",
	);
	assert.ok(errorBodyCancelled, "truncated error body is cancelled");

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
	await assert.rejects(observerCompletion(legacyCall), {
		name: "TimeoutError",
	});

	// Regional credentials must never be forwarded to a redirect target.
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		assert.equal(request.redirect, "manual");
		assert.equal(request.headers.get("api-key"), "fictional-regional-key");
		assert.ok(request.url.includes("fixture-eu"));
		return new Response(null, {
			status: 307,
			headers: { location: "https://elsewhere.example/model" },
		});
	};
	await assert.rejects(
		observerCompletion(
			options({
				API_SERVICE: {
					fetch: async () =>
						admission({
							providerApiKey: "fictional-regional-key",
							providerExecution: {
								provider: "azure-openai",
								requestModel: "gpt-5.6-terra",
								deployment: "gpt-5.6-terra",
								providerResource: "fixture-eu",
								providerOrigin: "https://fixture-eu.openai.azure.com",
								gatewayAccountId: "account",
								gatewayId: "gateway",
								transportKind: "gateway-https",
								apiKind: "azure-chat",
							},
						}),
				},
			}),
		),
		/: 307 /,
	);

	// Verify the billed rates on the outgoing request, including no override
	// without an admitted rate and no extra charge for Azure cache writes.
	const providerRate = {
		rateVersionId: "rate-terra",
		inputMicrousdPerMillion: 1_250_000,
		outputMicrousdPerMillion: 10_000_000,
		cacheReadMicrousdPerMillion: 125_000,
		cacheWriteMicrousdPerMillion: 1_250_000,
	};
	for (const rate of [providerRate, undefined]) {
		let customCost: string | null | undefined;
		globalThis.fetch = async (input, init) => {
			customCost = new Request(input, init).headers.get("cf-aig-custom-cost");
			return azureResponse();
		};
		await observerCompletion(
			options({
				API_SERVICE: { fetch: async () => admission({ providerRate: rate }) },
			}),
		);
		assert.deepEqual(
			customCost == null ? customCost : JSON.parse(customCost),
			rate
				? {
						per_token_in: 0.00000125,
						per_token_out: 0.00001,
						per_cache_read_token: 0.000000125,
						per_cache_write_token: 0,
					}
				: null,
		);
	}

	// The organization can use its own key or gateway without a platform Azure
	// deployment; a selected model without a route must fail before admission.
	for (const [ref, expectedWire] of [
		["anthropic/claude-fixture", "/anthropic/"],
		["gateway/fixture-gw/fixture-model", "https://gateway.example.test/v1"],
		["google-vertex/fixture-model", null],
	] as const) {
		globalThis.fetch = async (input, init) => {
			assert.ok(expectedWire);
			assert.ok(new Request(input, init).url.includes(expectedWire));
			throw new Error("controlled-wire-reached");
		};
		const call = options(
			{
				AZURE_OBSERVER_DEPLOYMENT: undefined,
				AI: noWorkersSend,
				API_SERVICE: {
					fetch: async (input, init) => {
						assert.ok(expectedWire, "an unsupported route is never admitted");
						const request = (await new Request(input, init).json()) as {
							json?: { execution?: unknown };
							execution?: unknown;
						};
						return admission({
							providerExecution: request.json?.execution ?? request.execution,
							tenantPaid: true,
							providerApiKey: "fictional-org-key",
							providerKeyId: "22222222-2222-4222-8222-222222222222",
						});
					},
				},
			},
			{
				modelRef: expectedWire === null ? ref : undefined,
				modelCatalog: modelCatalogConfig([
					modelCatalogEntry(autoRef),
					modelCatalogEntry(ref, {
						payer: "tenant",
						...(ref.startsWith("gateway/")
							? { gatewayBaseUrl: expectedWire! }
							: {}),
					}),
				]),
			},
		);
		await assert.rejects(
			observerCompletion(call),
			expectedWire ? /controlled-wire-reached/ : /Unsupported model route/,
		);
	}
} finally {
	globalThis.fetch = originalFetch;
}
