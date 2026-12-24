import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import assert from "node:assert/strict";
import { callWorkersAi } from "@tedix/workers-ai/transport";
import { verifyRuntimeInferenceOrigin } from "@tedix/auth/runtime-inference-origin";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import { workersAiKeyExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { workersAiClient } from "./workers-ai-client";
import { privateInferenceOriginGuard } from "./runtime-inference-origin";

const secret = "fixture-signing-secret";
const billingEnv = {
	SECRETS_MASTER_KEY: secret,
	TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
	AI_GATEWAY_ACCOUNT_ID: "account",
};
const gatewayEnv = { ...billingEnv, AI_GATEWAY_LLM_ID: "gateway" };
const gatewayTokens = {
	CF_AI_GATEWAY_TOKEN: "token",
	CF_WORKERS_AI_TOKEN: "token",
};
const attribution = { orgId: "org", tediId: "tedi" };
const executionId = "12345678-1234-4123-8123-123456789abc";

function fixtureGuard() {
	const identity = {
		owner: { ...attribution, objectId: "a".repeat(64) },
		className: "AgentTediDO" as const,
		path: [] as [],
		generation: 0,
	};
	return privateInferenceOriginGuard(
		{
			kind: "unselected_native",
			root: { ...identity, objectName: "root" },
			selected: { ...identity, identityName: "root", facetName: null },
			configurationHash: "b".repeat(64),
		},
		() => {},
	);
}
const receipt = (id = executionId) => ({
	allowed: true,
	settlementMode: "disabled",
	attributionVersion: 3,
	executionId: id,
	sendBefore: "2099-01-01T00:00:00.000Z",
	reservationId: null,
	expiresAt: null,
	estimatedCredits: null,
});

// Origin evidence goes to admission only, never into provider metadata.
for (const route of ["run", "binding", "https"] as const) {
	const savedFetch = globalThis.fetch;
	const sends: string[] = [];
	const tokens: string[] = [];
	const fetchWire = async (_input: unknown, init?: RequestInit) => {
		sends.push(new Headers(init?.headers).get("cf-aig-metadata") ?? "");
		return Response.json({ choices: [{ message: { content: "ok" } }] });
	};
	const env = {
		...gatewayEnv,
		...(route === "https" ? gatewayTokens : {}),
		...(route === "binding"
			? { AI_GATEWAY_BINDING_PROVIDERS: "workers-ai" }
			: {}),
		AI:
			route === "binding"
				? { fetch: fetchWire }
				: route === "https"
					? undefined
					: {
							run: async (
								_model: unknown,
								_body: unknown,
								options: { gateway: { metadata: unknown } },
							) => {
								sends.push(JSON.stringify(options.gateway.metadata));
								return { response: "ok" };
							},
						},
		API_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const envelope = (await new Request(input, init).json()) as any;
				const { originToken, ...request } = envelope.json ?? envelope;
				tokens.push(originToken);
				await verifyRuntimeInferenceOrigin({
					secret,
					request,
					token: originToken,
				});
				assert.ok(!JSON.stringify(request).includes("private-prompt"));
				return Response.json({ json: receipt() });
			},
		},
	};
	if (route === "https") globalThis.fetch = fetchWire as typeof fetch;
	const invoke = (guard?: () => void) =>
		callWorkersAi(workersAiClient(env as never, guard), "@cf/test", {
			messages: [{ role: "user", content: "private-prompt" }],
			attribution,
		});
	try {
		if (route === "run") {
			for (const guard of [undefined, () => {}]) {
				await assert.rejects(invoke(guard), /private native origin capture/);
			}
			assert.equal(tokens.length + sends.length, 0);
		}
		await invoke(fixtureGuard());
		assert.equal(tokens.length, 1);
		assert.equal(sends.length, 1);
		assert.doesNotMatch(sends[0]!, /originToken|configurationHash|objectId/);
		assert.ok(!sends[0]!.includes(tokens[0]!));

		// The two gateway routes share a dispatch guard; AI.run has its own.
		if (route !== "https") {
			const now = Date.now;
			const captured = now();
			Date.now = () => captured;
			try {
				const guard = fixtureGuard();
				env.API_SERVICE.fetch = async () => {
					Date.now = () => captured + 600_001;
					return Response.json({ json: receipt() });
				};
				await assert.rejects(invoke(guard), {
					name: "ProviderDispatchGuardError",
					phase: "before_dispatch",
					providerRequestSent: false,
				});
				assert.equal(sends.length, 1);
			} finally {
				Date.now = now;
			}
		}
	} finally {
		globalThis.fetch = savedFetch;
	}
}
// One reused factory: reverse admission completion and keep each execution attribution local.
{
	const responses = new Map<string, () => void>(),
		executions = new Map<string, string>(),
		sent = new Map<string, string>();
	const env = {
		...gatewayEnv,
		AI: {
			run: async (_model: unknown, body: any, options: any) => {
				const label = body.messages[0].content;
				sent.set(
					label,
					decodeAiGatewayAttribution(options.gateway.metadata.attribution)!
						.executionId!,
				);
				return { response: "ok" };
			},
		},
		API_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const envelope = (await new Request(input, init).json()) as any;
				const request = envelope.json ?? envelope;
				const label = request.metadata.source;
				const executionId = crypto.randomUUID();
				executions.set(label, executionId);
				await new Promise<void>((resolve) => responses.set(label, resolve));
				return Response.json({ json: receipt(executionId) });
			},
		},
	};
	const client = workersAiClient(env as never, fixtureGuard());
	const invoke = (label: string) =>
		callWorkersAi(client, "@cf/test", {
			messages: [{ role: "user", content: label }],
			attribution: { ...attribution, source: label },
		});
	const a = invoke("a"),
		b = invoke("b");
	while (responses.size < 2) await new Promise((r) => setTimeout(r, 1));
	responses.get("b")!();
	await b;
	responses.get("a")!();
	await a;
	assert.deepEqual(
		sent,
		new Map([
			["b", executions.get("b")!],
			["a", executions.get("a")!],
		]),
	);
}

// An own Workers AI key from Providers runs with no `AI` binding or Workers AI gateway.
{
	const savedFetch = globalThis.fetch;
	const usage: any[] = [];
	const wires: Request[] = [];
	const modelId = "@cf/fixture/own-key";
	const ref = `workers-ai/${modelId}`;
	const env = {
		...billingEnv,
		API_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const call = new Request(input, init);
				const envelope = (await call.json()) as any;
				const request = envelope.json ?? envelope;
				if (call.url.includes("recordProviderKeyUsage")) {
					usage.push(request);
					return Response.json({ json: { recorded: true } });
				}
				return Response.json({
					json: {
						...receipt(),
						tenantPaid: true,
						providerKeyId: "key/workers-ai",
						providerApiKey: "tenant-token",
						providerExecution: workersAiKeyExecutionIdentity({
							account: "tenantaccount1",
							model: modelId,
						}),
					},
				});
			},
		},
	};
	globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
		wires.push(new Request(input, init));
		return Response.json({
			choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
			usage: { prompt_tokens: 4, completion_tokens: 1 },
		});
	}) as typeof fetch;
	try {
		const { modelForRoute } = await import("./model-for-route");
		const { resolveModelRoute } = await import("./model-route");
		const route = resolveModelRoute(env as never, ref, [
			{ ...modelCatalogEntry(ref), payer: "tenant" },
		]);
		const model = modelForRoute(
			route,
			attribution,
			undefined,
			fixtureGuard(),
		) as any;
		await model.doGenerate({
			prompt: [{ role: "user", content: [{ type: "text", text: "hi" }] }],
		});
		assert.equal(wires.length, 1);
		assert.equal(
			wires[0]!.url,
			"https://api.cloudflare.com/client/v4/accounts/tenantaccount1/ai/v1/chat/completions",
		);
		assert.equal(wires[0]!.headers.get("authorization"), "Bearer tenant-token");
		assert.equal(wires[0]!.headers.has("cf-aig-authorization"), false);
		const body = (await wires[0]!.json()) as {
			model: unknown;
			messages: unknown;
		};
		assert.equal(body.model, modelId);
		assert.deepEqual(body.messages, [{ role: "user", content: "hi" }]);
		assert.deepEqual(
			usage.map(({ executionId, inputTokens, outputTokens }) => ({
				executionId,
				inputTokens,
				outputTokens,
			})),
			[{ executionId, inputTokens: 4, outputTokens: 1 }],
		);
	} finally {
		globalThis.fetch = savedFetch;
	}
}

// Standard Workers AI and the auto router each pass the caller's original signal.
for (const route of ["run", "auto"] as const) {
	const savedFetch = globalThis.fetch;
	const originalSign = crypto.subtle.sign.bind(crypto.subtle);
	const descriptor = Object.getOwnPropertyDescriptor(crypto.subtle, "sign");
	const controller = new AbortController();
	const calls: string[] = [];
	const unexpected = (target: string) => async () => {
		calls.push(target);
		throw new Error(`Unexpected ${target} after cancellation`);
	};
	const wire = unexpected("provider dispatch");
	const env = {
		...gatewayEnv,
		...(route === "auto" ? gatewayTokens : {}),
		AI: { fetch: wire, run: wire },
		API_SERVICE: { fetch: unexpected("billing admission") },
	};
	const messages = [{ role: "user" as const, content: "fixture" }];
	const request = {
		messages,
		attribution,
		signal: controller.signal,
	};
	const observerOptions = {
		modelCatalog: modelCatalogConfig([modelCatalogEntry("cloudflare/auto")]),
		env: env as never,
		modelRef: "cloudflare/auto",
		beforeDispatch: fixtureGuard(),
		...request,
		metadata: attribution,
	};
	Object.defineProperty(crypto.subtle, "sign", {
		configurable: true,
		value: async (...args: Parameters<typeof originalSign>) => {
			const algorithm = typeof args[0] === "string" ? args[0] : args[0].name;
			if (algorithm === "HMAC") {
				controller.abort(
					new Error("request canceled during actual HMAC signing"),
				);
				// The original signal survives replacing the caller's mutable option.
				request.signal = new AbortController().signal;
				observerOptions.signal = request.signal;
			}
			return originalSign(...args);
		},
	});
	globalThis.fetch = wire;
	try {
		await assert.rejects(
			route === "auto"
				? (await import("./observer-llm")).observerCompletion(observerOptions)
				: callWorkersAi(
						workersAiClient(env as never, fixtureGuard()),
						"@cf/test",
						request,
					),
			/request canceled during actual HMAC signing/,
		);
		assert.deepEqual(calls, []);
	} finally {
		globalThis.fetch = savedFetch;
		if (descriptor) Object.defineProperty(crypto.subtle, "sign", descriptor);
		else Reflect.deleteProperty(crypto.subtle, "sign");
	}
}
