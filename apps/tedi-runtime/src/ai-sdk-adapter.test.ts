/**
 * Assertions for the AI SDK adapter: Azure deployment selection, Gateway
 * request shaping, embedded tenant tool scope and schema caching, and the
 * dispatch guard at the real SDK boundary. Run: `bun run src/ai-sdk-adapter.test.ts`.
 */
import assert from "node:assert/strict";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import { asSchema, generateText } from "ai";
import { aiGatewayRequestSignal } from "./ai-request-guard";
import { azureModel } from "./ai-sdk-adapter";
import { selectAzureDeployment } from "./azure-deployment-selection";
import { azureGatewayRequest } from "./azure-gateway-request";
import { tedixMcpAITools } from "./mcp-ai-tools";
import { preparedTedixMcpAITools } from "./prepared-mcp-ai-tools";
import { privateInferenceOriginGuard } from "./runtime-inference-origin";
import { modelForRoute } from "./model-for-route";
import { resolveModelRoute } from "./model-route";

const callOptions = (toolCallId: string) => ({
	toolCallId,
	messages: [],
	context: undefined,
});
const tenantBinding = (
	conversationId: string,
	...toolAllowedCallables: string[]
) => ({
	conversationId,
	runId: "embedded-run",
	toolArgumentConstraints: { companyId: "8042" },
	toolNamespacePrefix: toolAllowedCallables[0]!.split(".")[0]!,
	toolAllowedCallables,
});
const toolSchema = (callable: string) => ({
	callable,
	parameters: {
		type: "object",
		properties: { id: { type: "integer" } },
		required: ["id"],
	},
});

// A caller abort or the timeout cancels the composed Gateway request signal.
{
	const caller = new AbortController();
	const composed = aiGatewayRequestSignal([caller.signal], 60_000);
	caller.abort("caller canceled");
	assert.equal(composed.reason, "caller canceled");

	const timed = aiGatewayRequestSignal([], 1);
	await new Promise<void>((resolve) =>
		timed.addEventListener("abort", () => resolve(), { once: true }),
	);
	assert.equal(timed.reason?.name, "TimeoutError");
}

// With no usable override the env deployment is returned byte-for-byte
// (`parseModelRef` trims; the default path must not). A valid Azure catalog
// override selects its model.
{
	const env = { AZURE_CHAT_DEPLOYMENT: " x " };
	const { entries } = modelCatalogConfig([
		modelCatalogEntry("azure-openai/gpt-5.6-terra", {}),
		modelCatalogEntry("cloudflare/auto", {}),
	]);
	for (const override of [
		undefined,
		{ modelRef: "cloudflare/auto" },
		{ modelRef: "azure-openai/not-in-catalog" },
	])
		assert.equal(selectAzureDeployment(env, override, entries), " x ");
	assert.equal(
		selectAzureDeployment(
			env,
			{ modelRef: "azure-openai/gpt-5.6-terra" },
			entries,
		),
		"gpt-5.6-terra",
	);
}

// Reject invalid discovery limits before dispatch, while keeping the limit optional.
{
	const search = tedixMcpAITools({} as never).tedix_mcp_search_tools!;
	const schema = asSchema(search.inputSchema);
	const query = "list projects";
	for (const limit of [0, 2.5, 26]) {
		const result = await schema.validate?.({ query, limit });
		assert.equal(result?.success, false, `limit ${limit} must be rejected`);
	}
	for (const input of [{ query }, { query, limit: 25 }]) {
		const result = await schema.validate?.(input);
		assert.equal(result?.success, true);
	}
}

// Embedded tenant scope disables Code Mode, rejects unlisted callables and
// forces host arguments. Budget cancellation still reaches the MCP transport.
{
	const calls: unknown[] = [];
	const signals: Array<AbortSignal | undefined> = [];
	const stubRuntime = {
		refreshConnections: async () => {},
		executeTool: async (
			_name: string,
			args: Record<string, unknown>,
			{ signal }: { signal?: AbortSignal },
		) => {
			calls.push(args);
			signals.push(signal);
			return { ok: true };
		},
	} as never;
	const tools = tedixMcpAITools(
		stubRuntime,
		tenantBinding(
			"embedded-conversation",
			"acme_staging.orders_status_summary",
			"work.list_work_items",
		),
	);
	assert.equal(tools.tedix_mcp_code, undefined);
	assert.equal(tools.tedix_mcp_search_tools, undefined);
	const controller = new AbortController();
	const call = (callable: string, args: Record<string, unknown>) =>
		tools.tedix_mcp_call_tool!.execute!(
			{ callable, args },
			{ ...callOptions(callable), abortSignal: controller.signal },
		);
	await call("acme_staging.orders_status_summary", {
		companyId: "1",
		statusId: 9,
	});
	const rejectedHostWrite = await call("acme_staging.add_order_comment", {
		companyId: "1",
		text: "hello",
	});
	await call("work.list_work_items", { limit: 3 });
	assert.equal((rejectedHostWrite as { ok: boolean }).ok, false);
	assert.deepEqual(calls, [
		{
			callable: "acme_staging.orders_status_summary",
			args: { companyId: "8042", statusId: 9 },
		},
		{ callable: "work.list_work_items", args: { limit: 3 } },
	]);
	controller.abort("budget exhausted");
	assert.deepEqual(
		signals.map((signal) => signal?.reason),
		["budget exhausted", "budget exhausted"],
	);
}

// Embedded exact calls warm once, recover once from a pre-dispatch sync
// backoff, and do not re-handshake before later questions.
{
	const order: string[] = [];
	const stubRuntime = {
		executeTool: async () => {
			order.push("execute");
			if (order.length === 2) throw new Error("MCP sync in failure backoff");
		},
		refreshConnections: async () => {
			order.push("refresh");
		},
	} as never;
	const tools = tedixMcpAITools(
		stubRuntime,
		tenantBinding("embedded-conversation", "acme_staging.orders_list"),
	);
	const call = () =>
		tools.tedix_mcp_call_tool!.execute!(
			{ callable: "acme_staging.orders_list", args: { limit: 1 } },
			callOptions("embedded"),
		);
	await call();
	await call();
	await call();
	assert.deepEqual(order, [
		"refresh",
		"execute",
		"refresh",
		"execute",
		"execute",
		"execute",
	]);
}

// Home exact calls and reviewer Code Mode recover from a detailed
// cold-connect backoff.
for (const [tool, input] of [
	[
		"tedix_mcp_call_tool",
		{
			callable: "tedix.validate_tedi_app_access",
			args: { tediId: "reviewer-id" },
		},
	],
	[
		"tedix_mcp_code",
		{
			code: "async () => tedix.validate_tedi_app_access({ tediId: 'reviewer-id' })",
		},
	],
] as const) {
	const order: string[] = [];
	const stubRuntime = {
		executeTool: async () => {
			order.push("execute");
			if (order.length === 1)
				throw new Error(
					"MCP sync in failure backoff after: MCP connect tedix timed out after 10000ms",
				);
			return { status: "valid" };
		},
		refreshConnections: async () => {
			order.push("refresh");
		},
	} as never;
	const tools = tedixMcpAITools(stubRuntime, {
		conversationId: "reviewer-conversation",
		runId: `reviewer-${tool}`,
	});
	assert.deepEqual(await tools[tool]!.execute!(input, callOptions(tool)), {
		status: "valid",
	});
	assert.deepEqual(order, ["execute", "refresh", "execute"]);
}

// Admitted tool schemas are resolved through the bound runtime once per
// window, per tenant and allowlist, and survive a recycled runtime.
{
	let describes = 0;
	const describeOptions: unknown[] = [];
	const stubRuntime = {
		executeTool: async (name: string, _args: unknown, options: unknown) => {
			if (name !== "tedix_mcp_code") return { ok: true };
			describeOptions.push(options);
			describes += 1;
			return toolSchema("acme_staging.orders_list");
		},
	} as never;
	const binding = tenantBinding(
		"tenant-a:session-1",
		"acme_staging.orders_list",
	);
	let clock = 1_000;
	const prepare = (runtime = stubRuntime, bound = binding) =>
		preparedTedixMcpAITools(runtime, bound, () => clock);

	await prepare();
	assert.deepEqual(describeOptions, [{ binding }]);

	// A Durable Object hibernates between questions and builds a new runtime.
	const recycledRuntime = {
		executeTool: async () =>
			assert.fail("cached schemas should survive hibernation"),
	} as never;
	const cached = await prepare(recycledRuntime);
	assert.match(
		String(cached.tedix_mcp_call_tool?.description),
		/"required":\["id"\]/,
	);

	clock += 11 * 60 * 1000;
	await prepare();
	assert.equal(describes, 2, "the window expires rather than pinning forever");

	const otherAllowlist = {
		...binding,
		toolAllowedCallables: ["acme_staging.orders_status"],
	};
	await prepare(stubRuntime, otherAllowlist);
	assert.equal(describes, 3, "a changed allowlist resolves again");

	await prepare(stubRuntime, {
		...binding,
		conversationId: "tenant-b:session-1",
	});
	assert.equal(describes, 4, "one tenant never reads another's schemas");

	await preparedTedixMcpAITools(stubRuntime, null);
	assert.equal(
		describes,
		4,
		"ordinary chat does not hydrate embedded metadata",
	);
}

// An empty description is retried, never cached.
{
	let describes = 0;
	const stubRuntime = {
		executeTool: async () => {
			describes += 1;
			return [];
		},
	} as never;
	const binding = tenantBinding("tenant-empty", "acme_staging.orders_list");
	await preparedTedixMcpAITools(stubRuntime, binding);
	await preparedTedixMcpAITools(stubRuntime, binding);
	assert.equal(describes, 2);
}

// A failed exact call is not replayed and invalidates only this binding's
// cached descriptions; discovery already warmed the connector.
{
	let discoveries = 0;
	let refreshes = 0;
	let actions = 0;
	const binding = tenantBinding("tenant-failed-action", "inventory.get_item");
	const runtime = {
		refreshConnections: async () => {
			refreshes += 1;
		},
		executeTool: async (name: string) => {
			if (name === "tedix_mcp_code") {
				discoveries += 1;
				return toolSchema("inventory.get_item");
			}
			actions += 1;
			throw new Error(
				"Structured content does not match the tool's output schema",
			);
		},
	} as never;
	const tools = await preparedTedixMcpAITools(runtime, binding);
	await tools.tedix_mcp_call_tool!.execute!(
		{ callable: "inventory.get_item", args: { id: 1 } },
		callOptions("schema-failure"),
	);
	assert.equal(refreshes, 0);
	assert.equal(actions, 1, "failed output validation must not replay");
	await preparedTedixMcpAITools(runtime, binding);
	assert.equal(discoveries, 2);
}

// An admitted callable with no schema is named as unavailable, and the
// partial read expires on the short window.
{
	let describes = 0;
	const stubRuntime = {
		executeTool: async () => {
			describes += 1;
			return [toolSchema("acme_staging.orders_detail")];
		},
	} as never;
	const binding = tenantBinding(
		"tenant-partial:session-1",
		"acme_staging.orders_detail",
		"acme_staging.orders_search",
	);
	let clock = 5_000;
	const prepare = () =>
		preparedTedixMcpAITools(stubRuntime, binding, () => clock);
	const tools = await prepare();
	assert.match(
		String(tools.tedix_mcp_call_tool?.description),
		/not available[^\n]*acme_staging\.orders_search/i,
	);
	await prepare();
	assert.equal(describes, 1, "a partial read is not re-described immediately");
	clock += 61 * 1000;
	await prepare();
	assert.equal(describes, 2, "a partial read expires on the short window");
}

// Connect-time warm and the first question share pending metadata, but not
// across runtimes or admitted sets.
{
	let describes = 0;
	const { promise: response, resolve: release } =
		Promise.withResolvers<ReturnType<typeof toolSchema>>();
	const newRuntime = () =>
		({
			executeTool: async () => {
				describes++;
				return response;
			},
		}) as never;
	const runtime = newRuntime();
	const binding = tenantBinding(
		"singleflight-owner:embed:first",
		"inventory.get_item",
	);
	const warm = preparedTedixMcpAITools(runtime, binding);
	const turn = preparedTedixMcpAITools(runtime, {
		...binding,
		runId: "chat:first",
	});
	assert.equal(describes, 1, "warm and turn must not duplicate discovery");
	const other = preparedTedixMcpAITools(newRuntime(), binding);
	assert.equal(describes, 2, "a separate runtime prepares its own connector");
	const changed = preparedTedixMcpAITools(runtime, {
		...binding,
		toolAllowedCallables: ["inventory.list_items"],
	});
	assert.equal(describes, 3, "a different admitted set must not join");
	release(toolSchema("inventory.get_item"));
	const [warmTools, turnTools] = await Promise.all([
		warm,
		turn,
		other,
		changed,
	]);
	for (const tools of [warmTools, turnTools])
		assert.match(
			String(tools.tedix_mcp_call_tool?.description),
			/"required":\["id"\]/,
		);
}

// A failed shared read clears its pending promise so the next request retries.
{
	let describes = 0;
	const { promise: pending, reject } = Promise.withResolvers<never>();
	const runtime = {
		executeTool: async () => {
			describes++;
			return describes === 1 ? pending : toolSchema("inventory.get_item");
		},
	} as never;
	const binding = tenantBinding(
		"singleflight-retry:embed:first",
		"inventory.get_item",
	);
	const first = preparedTedixMcpAITools(runtime, binding);
	const second = preparedTedixMcpAITools(runtime, binding);
	reject(new Error("temporary metadata failure"));
	await Promise.all([first, second]);
	assert.equal(describes, 1);
	const retried = await preparedTedixMcpAITools(runtime, binding);
	assert.equal(describes, 2);
	assert.match(
		String(retried.tedix_mcp_call_tool?.description),
		/"required":\["id"\]/,
	);
}

// Refuse unexpected SDK destinations and requests without a deployment.
{
	const providerRoot =
		"https://workers-binding.ai/ai-gateway/gateways/test/azure-openai";
	const body = '{"model":"gpt-5.6-terra"}';
	const urlWithUserInfo = new URL(
		"https://resource.openai.azure.com/openai/v1/responses",
	);
	urlWithUserInfo.username = "user";
	for (const url of [
		"https://resource.openai.azure.com/openai/deployments/model/chat/completions?api-version=2025-03-01-preview",
		"http://resource.openai.azure.com/openai/v1/responses",
		"https://resource.openai.azure.com.evil.test/openai/v1/responses",
		"https://resource.openai.azure.com:444/openai/v1/responses",
		urlWithUserInfo.href,
		"https://resource.openai.azure.com/openai/v1/responses?api-version=old",
		"https://resource.openai.azure.com/openai/deployments/model/responses",
	])
		assert.throws(
			() => azureGatewayRequest(url, providerRoot, body),
			/Refusing Azure/,
		);
	assert.throws(
		() =>
			azureGatewayRequest(
				"https://resource.openai.azure.com/openai/v1/responses",
				providerRoot,
				"{}",
			),
		/missing its deployment/,
	);
}

const admission = (extra: Record<string, unknown> = {}) =>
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
			...extra,
		},
	});
const completedResponse = () =>
	Response.json({
		id: "resp-test",
		object: "response",
		created_at: 1,
		model: "gpt-5.6-terra",
		status: "completed",
		output: [
			{
				type: "message",
				id: "msg-test",
				role: "assistant",
				content: [{ type: "output_text", text: "ok", annotations: [] }],
			},
		],
		usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
	});
type GatewayRoute = "https" | "binding";
const gatewayRoutes = ["https", "binding"] as const;
const baseEnv = (route: GatewayRoute) => ({
	AZURE_OPENAI_RESOURCE: "fixture",
	AZURE_OPENAI_API_VERSION: "test",
	AZURE_CHAT_DEPLOYMENT: "gpt-5.6-terra",
	AZURE_OBSERVER_DEPLOYMENT: "gpt-5.6-terra",
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "gateway",
	CF_AI_GATEWAY_TOKEN: "token",
	SECRETS_MASTER_KEY: "fixture-signing-secret",
	TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
	...(route === "binding"
		? { AI_GATEWAY_BINDING_PROVIDERS: "azure-openai" }
		: {}),
});

function privateCapturedGuard(recheck: () => void): () => void {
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
const responsesModel = (env: unknown, guard = privateCapturedGuard(() => {})) =>
	azureModel(
		env as never,
		{ orgId: "org", tediId: "fixture-tedi" },
		undefined,
		guard,
	).responses("gpt-5.6-terra");
async function withFetch(
	fetch: typeof globalThis.fetch,
	body: () => Promise<void>,
) {
	const savedFetch = globalThis.fetch;
	globalThis.fetch = fetch;
	try {
		await body();
	} finally {
		globalThis.fetch = savedFetch;
	}
}
const gatewayWire = (route: GatewayRoute, wire: typeof fetch) =>
	route === "binding"
		? {
				AI: { fetch: wire },
				fetch: async () => assert.fail("Gateway binding fell back to HTTPS"),
			}
		: { fetch: wire };

// Real adapter/SDK boundary with frozen caller options: function strictness
// stays separate from structured output, and the caller's input is not mutated.
{
	const { responsesFixtureStream } =
		await import("../test/pi-runtime/responses-recovery-fixture");
	const model = responsesModel({
		...baseEnv("binding"),
		API_SERVICE: { fetch: async () => admission() },
		AI: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const body = (await new Request(input, init).json()) as Record<
					string,
					any
				>;
				assert.deepEqual(
					body.tools
						.slice(0, 2)
						.map((entry: { strict: boolean }) => entry.strict),
					[false, true],
				);
				assert.deepEqual(body.tools[0].parameters, schema);
				assert.equal(body.text.format.strict, true);
				assert.equal(body.store, false);
				return body.stream ? responsesFixtureStream(2) : completedResponse();
			},
		},
	});
	const schema = {
		type: "object" as const,
		properties: { optional: { type: "string" as const } },
		additionalProperties: false,
	};
	Object.freeze(schema.properties.optional);
	Object.freeze(schema.properties);
	Object.freeze(schema);
	const options = {
		prompt: [
			{
				role: "user" as const,
				content: [{ type: "text" as const, text: "inspect" }],
			},
		],
		providerOptions: {
			azure: { strictJsonSchema: true },
		},
		responseFormat: {
			type: "json" as const,
			name: "answer",
			schema: {
				type: "object" as const,
				properties: { answer: { type: "string" as const } },
				required: ["answer"],
				additionalProperties: false,
			},
		},
		tools: [
			{
				type: "function" as const,
				name: "default_omission",
				inputSchema: schema,
			},
			{
				type: "function" as const,
				name: "explicit_strict",
				inputSchema: schema,
				strict: true,
			},
		],
	};
	for (const entry of options.tools) Object.freeze(entry);
	Object.freeze(options.tools);
	const before = structuredClone(options);
	for (const streaming of [false, true]) {
		if (streaming) {
			const result = await model.doStream(options);
			for await (const _part of result.stream) {
			}
		} else await model.doGenerate(options);
		assert.deepEqual(options, before, "caller options must not be mutated");
	}
}

// Revocation and cancellation during billing admission both prevent dispatch.
for (const route of gatewayRoutes) {
	let sends = 0;
	let active = true;
	const { promise: barrier, resolve: release } = Promise.withResolvers<void>();
	const { promise: started, resolve: entered } = Promise.withResolvers<void>();
	const transport = gatewayWire(route, async () => {
		sends++;
		return completedResponse();
	});
	const env = {
		...baseEnv(route),
		AI: transport.AI,
		API_SERVICE: {
			fetch: async () => {
				entered();
				await barrier;
				return admission();
			},
		},
	};
	const guard = () => {
		if (!active) throw new Error("revoked");
	};
	const invoke = (recheck: () => void, signal?: AbortSignal) =>
		generateText({
			model: responsesModel(env, privateCapturedGuard(recheck)),
			prompt: "fixture",
			maxRetries: 0,
			abortSignal: signal,
		});
	await withFetch(transport.fetch, async () => {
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
		await assert.rejects(
			invoke(async () => {}),
			{ phase: "before_dispatch" },
		);
		assert.equal(sends, 0);
		const cancelled = new AbortController();
		env.API_SERVICE.fetch = async () => {
			cancelled.abort(new Error("turn cancelled"));
			return admission();
		};
		await assert.rejects(invoke(guard, cancelled.signal), /turn cancelled/);
		assert.equal(sends, 0, `${route} billing does not bypass cancellation`);
	});
}

// Real SDK retries share the original private capture's clock.
for (const route of gatewayRoutes) {
	const now = Date.now,
		time = now();
	let wires = 0,
		bills = 0;
	Date.now = () => time;
	const guard = privateCapturedGuard(() => {});
	const transport = gatewayWire(route, async () => {
		wires++;
		Date.now = () => time + 600_001;
		return new Response("unknown-503", { status: 503 });
	});
	const env = {
		...baseEnv(route),
		AI: transport.AI,
		API_SERVICE: {
			fetch: async () => {
				bills++;
				return admission();
			},
		},
	};
	try {
		await withFetch(transport.fetch, async () => {
			await assert.rejects(
				generateText({
					model: responsesModel(env, guard),
					prompt: "fixture",
					maxRetries: 1,
				}),
				(error: any) => {
					assert.equal(error.name, "AI_RetryError");
					assert.equal(error.lastError.phase, "before_dispatch");
					assert.equal(error.lastError.providerRequestSent, false);
					assert.equal(error.errors[0].statusCode, 503);
					return true;
				},
			);
		});
		assert.equal(wires, 1);
		assert.equal(bills, 1);
	} finally {
		Date.now = now;
	}
}

// Concurrent requests on one model each send their own admitted execution,
// even when admissions resolve in reverse order.
for (const route of gatewayRoutes) {
	const pending = new Map<number, () => void>(),
		executions = new Map<number, string>(),
		sent = new Map<number, string>();
	const { decodeAiGatewayAttribution } =
		await import("@tedix/api-contract/schemas/ai-gateway-attribution");
	const transport = gatewayWire(route, async (input, init) => {
		const request = new Request(input, init),
			body = (await request.json()) as any;
		const metadata = request.headers.get("cf-aig-metadata")!;
		const gatewayRoot =
			route === "binding"
				? "https://workers-binding.ai/ai-gateway/gateways/gateway"
				: "https://gateway.ai.cloudflare.com/v1/account/gateway";
		assert.equal(
			request.url,
			`${gatewayRoot}/azure-openai/fixture/openai/v1/responses`,
		);
		if (route === "https")
			assert.equal(request.headers.get("cf-aig-authorization"), "Bearer token");
		assert.equal(request.headers.get("cf-aig-no-wholesale"), "true");
		assert.equal(request.headers.has("api-key"), false);
		sent.set(
			body.max_output_tokens,
			decodeAiGatewayAttribution(JSON.parse(metadata).attribution)!
				.executionId!,
		);
		assert.ok(!metadata.includes("originToken"));
		assert.ok(!metadata.includes("objectId"));
		return completedResponse();
	});
	const env = {
		...baseEnv(route),
		AI: transport.AI,
		API_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const envelope = (await new Request(input, init).json()) as any;
				const tokens = (envelope.json ?? envelope).estimatedOutputTokens,
					executionId = crypto.randomUUID();
				executions.set(tokens, executionId);
				await new Promise<void>((resolve) => pending.set(tokens, resolve));
				return admission({ executionId });
			},
		},
	};
	await withFetch(transport.fetch, async () => {
		const model = responsesModel(env);
		const send = (prompt: string, maxOutputTokens: number) =>
			generateText({ model, prompt, maxOutputTokens, maxRetries: 0 });
		const a = send("first", 11),
			b = send("second", 22);
		while (pending.size < 2) await new Promise((r) => setTimeout(r, 1));
		pending.get(22)!();
		await b;
		pending.get(11)!();
		await a;
		assert.deepEqual(
			sent,
			new Map([
				[22, executions.get(22)!],
				[11, executions.get(11)!],
			]),
		);
	});
}

// Regional credentials are never forwarded to a redirect target, and the
// send carries the admitted governed rate for the Gateway cost log.
{
	let status = 300,
		sends = 0;
	const env = {
		...baseEnv("https"),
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
						apiKind: "azure-responses",
					},
					providerRate: {
						rateVersionId: "rate-terra",
						inputMicrousdPerMillion: 1_250_000,
						outputMicrousdPerMillion: 10_000_000,
						cacheReadMicrousdPerMillion: 125_000,
						cacheWriteMicrousdPerMillion: 1_250_000,
					},
				}),
		},
	};
	await withFetch(
		async (input, init) => {
			sends++;
			const request = new Request(input, init);
			assert.equal(request.redirect, "manual");
			assert.equal(request.headers.get("api-key"), "fictional-regional-key");
			assert.ok(request.url.includes("fixture-eu"));
			assert.deepEqual(JSON.parse(request.headers.get("cf-aig-custom-cost")!), {
				per_token_in: 0.00000125,
				per_token_out: 0.00001,
				per_cache_read_token: 0.000000125,
				per_cache_write_token: 0,
			});
			return new Response(null, {
				status,
				headers: { location: "https://elsewhere.example/model" },
			});
		},
		async () => {
			const model = responsesModel(env);
			for (status of [300, 307, 399]) {
				await assert.rejects(
					generateText({ model, prompt: "hello", maxRetries: 0 }),
					new RegExp(`HTTP ${status}`),
				);
			}
		},
	);
	assert.equal(sends, 3);
}

// A tenant Azure deployment serves chat with all platform wiring absent.
{
	const admitted: any[] = [];
	const reports: any[] = [];
	const env = {
		SECRETS_MASTER_KEY: "fixture-signing-secret",
		TEDIX_BILLING_SETTLEMENT_MODE: "managed",
		API_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const rpc = new Request(input, init);
				const envelope = (await rpc.json()) as any;
				const request = envelope.json ?? envelope;
				if (rpc.url.endsWith("/recordProviderKeyUsage")) {
					reports.push(request);
					return Response.json({ json: { recorded: true } });
				}
				admitted.push(request.execution);
				return admission({
					settlementMode: "managed",
					tenantPaid: true,
					providerKeyId: "key/azure-openai",
					providerApiKey: "fictional-org-key",
					providerExecution: {
						...request.execution,
						providerResource: "org-resource",
						providerOrigin: "https://org-resource.openai.azure.com",
					},
				});
			},
		},
	};
	const sent: Request[] = [];
	await withFetch(
		async (input, init) => {
			sent.push(new Request(input, init));
			return completedResponse();
		},
		async () => {
			const route = resolveModelRoute(
				env as never,
				"azure-openai/gpt-5.6-terra",
			);
			await generateText({
				model: modelForRoute(
					route,
					{ orgId: "org", tediId: "fixture-tedi" },
					undefined,
					privateCapturedGuard(() => {}),
				),
				prompt: "hello",
				maxRetries: 0,
			});
		},
	);
	assert.equal(admitted[0].transportKind, "direct-https");
	assert.equal(admitted[0].gatewayAccountId, null);
	assert.equal(admitted[0].requestModel, "gpt-5.6-terra");
	assert.equal(sent.length, 1);
	assert.equal(
		sent[0]!.url,
		"https://org-resource.openai.azure.com/openai/v1/responses",
	);
	assert.equal(sent[0]!.redirect, "manual");
	assert.equal(sent[0]!.headers.get("api-key"), "fictional-org-key");
	assert.equal(sent[0]!.headers.get("cf-aig-authorization"), null);
	assert.equal(reports.length, 1);
	assert.equal(reports[0].organizationId, "org");
}
