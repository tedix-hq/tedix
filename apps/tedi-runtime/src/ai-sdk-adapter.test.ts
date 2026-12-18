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
import { selectAzureDeployment as configured_selectAzureDeployment } from "./azure-deployment-selection";
import {
	azureGatewayByokHeaders,
	azureGatewayRequest,
} from "./azure-gateway-request";
import {
	embeddedSchemaCacheKey,
	preparedTedixMcpAITools,
	tedixMcpAITools,
} from "./mcp-ai-tools";
import { privateInferenceOriginGuard } from "./runtime-inference-origin";
import { modelForRoute, resolveModelRoute } from "./model-route";

const fixtureCatalog = modelCatalogConfig([
	modelCatalogEntry("azure-openai/gpt-5.6-terra", {}),
	modelCatalogEntry("cloudflare/auto", {}),
]);
const selectAzureDeployment = (
	...args: Parameters<typeof configured_selectAzureDeployment>
) => {
	const values = [...args];
	values[2] ??= fixtureCatalog.entries;
	return configured_selectAzureDeployment(
		...(values as Parameters<typeof configured_selectAzureDeployment>),
	);
};
const callOptions = (toolCallId: string) => ({
	toolCallId,
	messages: [],
	context: undefined,
});

// A caller abort or the timeout cancels the composed Gateway request signal.
{
	const caller = new AbortController();
	const composed = aiGatewayRequestSignal([caller.signal], 60_000);
	caller.abort("caller canceled");
	assert.equal(composed.aborted, true);
	assert.equal(composed.reason, "caller canceled");

	const timed = aiGatewayRequestSignal([], 1);
	await new Promise<void>((resolve) =>
		timed.addEventListener("abort", () => resolve(), { once: true }),
	);
	assert.equal(timed.aborted, true);
}

// BYOK headers drop the Worker's provider key and forbid wholesale billing.
{
	const headers = azureGatewayByokHeaders(
		{
			"api-key": "stale-worker-key",
			"x-test": "kept",
			"cf-aig-no-wholesale": "false",
		},
		"gateway-token",
		JSON.stringify({ surface: "tedi", tediId: "cto" }),
	);
	assert.equal(headers.has("api-key"), false);
	assert.equal(headers.get("cf-aig-no-wholesale"), "true");
	assert.equal(headers.get("cf-aig-authorization"), "Bearer gateway-token");
	assert.equal(headers.get("x-test"), "kept");
}

// With no usable override the env deployment is returned byte-for-byte
// (`parseModelRef` trims; the default path must not). A valid Azure catalog
// override selects its model.
{
	const env = { AZURE_CHAT_DEPLOYMENT: " x " };
	for (const override of [
		undefined,
		null,
		{ modelRef: "anthropic/claude-opus" },
		{ modelRef: "azure-openai/not-in-catalog" },
		{ modelRef: "garbage" },
	])
		assert.equal(selectAzureDeployment(env, override), " x ");
	assert.equal(
		selectAzureDeployment(env, { modelRef: "azure-openai/gpt-5.6-terra" }),
		"gpt-5.6-terra",
	);
}

// Reject invalid discovery limits before dispatch, while keeping the limit optional.
{
	const search = tedixMcpAITools({} as never).tedix_mcp_search_tools!;
	const schema = asSchema(search.inputSchema);
	const query = "list projects";
	for (const limit of [-1, 2.5, 26, 10_000]) {
		const result = await schema.validate?.({ query, limit });
		assert.equal(result?.success, false, `limit ${limit} must be rejected`);
	}
	for (const input of [{ query }, { query, limit: 1 }, { query, limit: 25 }]) {
		const result = await schema.validate?.(input);
		assert.equal(result?.success, true);
	}
}

// Budget cancellation reaches the MCP core transport.
{
	let observed: AbortSignal | undefined;
	const runtime = {
		executeTool: async (
			_name: string,
			_args: unknown,
			options: { signal?: AbortSignal },
		) => {
			observed = options.signal;
			return {};
		},
	} as never;
	const controller = new AbortController();
	await tedixMcpAITools(runtime).tedix_mcp_call_tool!.execute!(
		{ callable: "work.add_work_item_comment", args: {} },
		{ ...callOptions("budget-test"), abortSignal: controller.signal },
	);
	controller.abort();
	assert.equal(observed?.aborted, true);
}

// Embedded tenant scope disables Code Mode, rejects unlisted callables and
// forces host arguments.
{
	const calls: Array<{ name: string; args: unknown }> = [];
	const stubRuntime = {
		refreshConnections: async () => {},
		executeTool: async (name: string, args: Record<string, unknown>) => {
			calls.push({ name, args });
			return { ok: true };
		},
	} as never;
	const tools = tedixMcpAITools(stubRuntime, {
		conversationId: "embedded-conversation",
		runId: "embedded-run",
		toolArgumentConstraints: { companyId: "8042" },
		toolNamespacePrefix: "acme_staging",
		toolAllowedCallables: [
			"acme_staging.orders_status_summary",
			"work.list_work_items",
		],
	});
	assert.deepEqual(Object.keys(tools), [
		"mcp_read_result",
		"tedix_mcp_call_tool",
	]);
	const call = (callable: string, args: Record<string, unknown>) =>
		tools.tedix_mcp_call_tool!.execute!(
			{ callable, args } as never,
			callOptions(callable),
		);
	await call("acme_staging.orders_status_summary", {
		companyId: "1",
		statusId: 9,
	});
	const rejected = await call("identity.identity_me", {});
	const rejectedHostWrite = await call("acme_staging.add_order_comment", {
		companyId: "1",
		text: "hello",
	});
	await call("work.list_work_items", { limit: 3 });
	assert.deepEqual(rejected, {
		ok: false,
		error: "This tool is not permitted for the tenant-bound embedded session.",
		tool: "tedix_mcp_call_tool",
	});
	assert.deepEqual(rejectedHostWrite, rejected);
	assert.deepEqual(calls, [
		{
			name: "tedix_mcp_call_tool",
			args: {
				callable: "acme_staging.orders_status_summary",
				args: { companyId: "8042", statusId: 9 },
			},
		},
		{
			name: "tedix_mcp_call_tool",
			args: { callable: "work.list_work_items", args: { limit: 3 } },
		},
	]);
}

// Embedded exact calls warm once, recover once from a pre-dispatch sync
// backoff, and do not re-handshake before later questions.
{
	const order: string[] = [];
	const stubRuntime = {
		executeTool: async (_name: string, args: Record<string, unknown>) => {
			order.push("execute");
			if (order.length === 2) throw new Error("MCP sync in failure backoff");
			assert.deepEqual(args, {
				callable: "acme_staging.orders_list",
				args: { limit: 1, companyId: "1" },
			});
			return { orders: [{ id: 1, companyId: 1 }] };
		},
		refreshConnections: async () => {
			order.push("refresh");
		},
	} as never;
	const tools = tedixMcpAITools(stubRuntime, {
		conversationId: "embedded-conversation",
		runId: "embedded-run",
		toolArgumentConstraints: { companyId: "1" },
		toolNamespacePrefix: "acme_staging",
		toolAllowedCallables: ["acme_staging.orders_list"],
	});
	const call = () =>
		tools.tedix_mcp_call_tool?.execute?.(
			{ callable: "acme_staging.orders_list", args: { limit: 1 } } as never,
			callOptions("embedded"),
		);
	assert.deepEqual(await call(), { orders: [{ id: 1, companyId: 1 }] });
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
		executeTool: async (name: string, args: Record<string, unknown>) => {
			order.push("execute");
			assert.equal(name, tool);
			assert.deepEqual(args, input);
			if (order.length === 1)
				throw new Error(
					"MCP sync in failure backoff after: MCP connect tedix timed out after 10000ms",
				);
			return { status: "valid", ok: true };
		},
		refreshConnections: async () => {
			order.push("refresh");
		},
	} as never;
	const tools = tedixMcpAITools(stubRuntime, {
		conversationId: "reviewer-conversation",
		runId: `reviewer-${tool}`,
	});
	assert.deepEqual(
		await tools[tool]?.execute?.(input as never, callOptions(tool)),
		{ status: "valid", ok: true },
	);
	assert.deepEqual(order, ["execute", "refresh", "execute"]);
}

// Admitted tool schemas are resolved through the bound runtime once per
// window, per tenant and allowlist, and survive a recycled runtime.
{
	let describes = 0;
	const describeOptions: unknown[] = [];
	const stubRuntime = {
		refreshConnections: async () => {},
		executeTool: async (
			name: string,
			args: Record<string, unknown>,
			options: unknown,
		) => {
			if (name !== "tedix_mcp_code") return { ok: true };
			assert.match(String(args.code), /discover.describe/);
			describeOptions.push(options);
			describes += 1;
			return {
				callable: "acme_staging.orders_list",
				parameters: {
					type: "object",
					properties: { id: { type: "integer" } },
					required: ["id"],
				},
			};
		},
	} as never;
	const binding = {
		conversationId: "tenant-a:session-1",
		runId: "embedded-run",
		toolArgumentConstraints: { companyId: "1" },
		toolNamespacePrefix: "acme_staging",
		toolAllowedCallables: ["acme_staging.orders_list"],
	};
	let clock = 1_000;
	const prepare = (runtime = stubRuntime, bound = binding) =>
		preparedTedixMcpAITools(runtime, bound as never, () => clock);

	const first = await prepare();
	assert.equal(describes, 1);
	assert.deepEqual(describeOptions, [{ binding }]);
	assert.deepEqual(Object.keys(first), [
		"mcp_read_result",
		"tedix_mcp_call_tool",
	]);
	assert.match(
		String(first.tedix_mcp_call_tool?.description),
		/"required":\["id"\]/,
	);

	const second = await prepare();
	assert.equal(describes, 1, "a later turn reuses the resolved schemas");
	assert.match(
		String(second.tedix_mcp_call_tool?.description),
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
	assert.notEqual(
		embeddedSchemaCacheKey(binding as never),
		embeddedSchemaCacheKey(otherAllowlist as never),
	);

	// A Durable Object hibernates between questions and builds a new runtime.
	const recycledRuntime = {
		executeTool: async () => {
			describes += 1;
			return [];
		},
	} as never;
	await prepare(recycledRuntime);
	assert.equal(describes, 3, "a recycled runtime reuses the resolved schemas");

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
	const binding = {
		conversationId: "c",
		runId: "r",
		toolArgumentConstraints: { companyId: "1" },
		toolNamespacePrefix: "acme_staging",
		toolAllowedCallables: ["acme_staging.orders_list"],
	};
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
	const binding = {
		conversationId: "schema-warm-regression:session",
		runId: "run",
		toolArgumentConstraints: { companyId: "8042" },
		toolNamespacePrefix: "inventory",
		toolAllowedCallables: ["inventory.get_item"],
	};
	const runtime = {
		refreshConnections: async () => {
			refreshes += 1;
		},
		executeTool: async (name: string) => {
			if (name === "tedix_mcp_code") {
				discoveries += 1;
				return {
					callable: "inventory.get_item",
					parameters: {
						type: "object",
						properties: { id: { type: "integer" } },
					},
				};
			}
			actions += 1;
			throw new Error(
				"Structured content does not match the tool's output schema",
			);
		},
	} as never;
	const tools = await preparedTedixMcpAITools(runtime, binding);
	await tools.tedix_mcp_call_tool?.execute?.(
		{ callable: "inventory.get_item", args: { id: 1 } } as never,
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
			return [
				{
					callable: "acme_staging.orders_detail",
					parameters: {
						type: "object",
						properties: { id: { type: "integer" } },
					},
				},
			];
		},
	} as never;
	const binding = {
		conversationId: "tenant-partial:session-1",
		runId: "embedded-run",
		toolArgumentConstraints: { companyId: "8042" },
		toolNamespacePrefix: "acme_staging",
		toolAllowedCallables: [
			"acme_staging.orders_detail",
			"acme_staging.orders_search",
		],
	};
	let clock = 5_000;
	const tools = await preparedTedixMcpAITools(
		stubRuntime,
		binding as never,
		() => clock,
	);
	assert.match(
		String(tools.tedix_mcp_call_tool?.description),
		/Not available in this session[\s\S]*acme_staging\.orders_search/,
	);
	await preparedTedixMcpAITools(stubRuntime, binding as never, () => clock);
	assert.equal(describes, 1, "a partial read is not re-described immediately");
	clock += 61 * 1000;
	await preparedTedixMcpAITools(stubRuntime, binding as never, () => clock);
	assert.equal(describes, 2, "a partial read expires on the short window");
}

// Connect-time warm and the first question share pending metadata, but not
// across runtimes or admitted sets.
{
	let describes = 0;
	let release!: (rows: unknown[]) => void;
	const response = new Promise<unknown[]>((resolve) => {
		release = resolve;
	});
	const newRuntime = () =>
		({
			executeTool: async () => {
				describes++;
				return response;
			},
		}) as never;
	const runtime = newRuntime();
	const binding = {
		conversationId: "singleflight-owner:embed:first",
		runId: "warm:first",
		toolArgumentConstraints: { companyId: "8042" },
		toolNamespacePrefix: "inventory",
		toolAllowedCallables: ["inventory.get_item"],
	};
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
	release([{ callable: "inventory.get_item", parameters: { type: "object" } }]);
	const [warmTools, turnTools] = await Promise.all([
		warm,
		turn,
		other,
		changed,
	]);
	assert.equal(
		warmTools.tedix_mcp_call_tool?.description,
		turnTools.tedix_mcp_call_tool?.description,
	);
}

// A failed shared read clears its pending promise so the next request retries.
{
	let describes = 0;
	let reject!: (reason: Error) => void;
	const pending = new Promise<unknown[]>((_, rejectRead) => {
		reject = rejectRead;
	});
	const runtime = {
		executeTool: async () => {
			describes++;
			return describes === 1
				? pending
				: [{ callable: "inventory.get_item", parameters: { type: "object" } }];
		},
	} as never;
	const binding = {
		conversationId: "singleflight-retry:embed:first",
		runId: "retry-run",
		toolArgumentConstraints: { companyId: "8042" },
		toolNamespacePrefix: "inventory",
		toolAllowedCallables: ["inventory.get_item"],
	};
	const first = preparedTedixMcpAITools(runtime, binding);
	const second = preparedTedixMcpAITools(runtime, binding);
	reject(new Error("temporary metadata failure"));
	await Promise.all([first, second]);
	assert.equal(describes, 1);
	const retried = await preparedTedixMcpAITools(runtime, binding);
	assert.equal(describes, 2);
	assert.match(
		String(retried.tedix_mcp_call_tool?.description),
		/inventory.get_item/,
	);
}

// Only the exact Azure v1 Responses origin and path are rewritten to the Gateway.
{
	const providerRoot =
		"https://workers-binding.ai/ai-gateway/gateways/test/azure-openai";
	const body = '{"model":"gpt-5.6-terra"}';
	assert.deepEqual(
		azureGatewayRequest(
			"https://resource.openai.azure.com/openai/v1/responses",
			providerRoot,
			body,
		),
		{
			api: "responses",
			model: "gpt-5.6-terra",
			url: `${providerRoot}/resource/openai/v1/responses`,
		},
	);
	const userinfoUrl = new URL(
		"https://resource.openai.azure.com/openai/v1/responses",
	);
	userinfoUrl.username = "user";
	for (const url of [
		"https://resource.openai.azure.com/openai/deployments/model/chat/completions?api-version=2025-03-01-preview",
		"http://resource.openai.azure.com/openai/v1/responses",
		"https://resource.openai.azure.com.evil.test/openai/v1/responses",
		"https://resource.openai.azure.com:444/openai/v1/responses",
		userinfoUrl.href,
		"https://resource.openai.azure.com/openai/v1/responses?api-version=old",
		"https://resource.openai.azure.com/openai/deployments/model/responses",
		"https://resource.openai.azure.com/openai/v1/unknown",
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
const baseEnv = (route: "https" | "binding") => ({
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

// Real adapter/SDK boundary with frozen caller options: function strictness
// stays separate from structured output, and the caller's input is not mutated.
{
	const { responsesFixtureStream } =
		await import("../test/pi-runtime/responses-recovery-fixture");
	const requests: Record<string, any>[] = [];
	const model = responsesModel({
		...baseEnv("binding"),
		API_SERVICE: { fetch: async () => admission() },
		AI: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const body = (await new Request(input, init).json()) as Record<
					string,
					any
				>;
				requests.push(body);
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
			azure: { reasoningEffort: "medium", strictJsonSchema: true },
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
			{
				type: "function" as const,
				name: "explicit_omission",
				inputSchema: schema,
				strict: false,
			},
			{
				type: "provider" as const,
				id: "openai.web_search" as const,
				name: "search",
				args: { searchContextSize: "low" },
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
		const wire = requests.at(-1)!;
		assert.deepEqual(
			wire.tools.slice(0, 3).map((entry: { strict: boolean }) => entry.strict),
			[false, true, false],
		);
		for (const entry of wire.tools.slice(0, 3))
			assert.deepEqual(entry.parameters, schema);
		assert.equal(wire.tools[3].type, "web_search");
		assert.equal(wire.text.format.strict, true);
		assert.equal(wire.store, false);
		assert.deepEqual(options, before, "caller options must not be mutated");
	}
}

// The dispatch guard runs after billing admission and fences every send,
// including SDK retries and a cancellation that lands after admission.
for (const route of ["https", "binding"] as const) {
	let retryProbe = false;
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
		if (retryProbe) {
			active = false;
			return new Response("scripted transient provider failure", {
				status: 503,
			});
		}
		throw new Error("controlled-wire-reached");
	};
	const env = {
		...baseEnv(route),
		AI: { fetch: wire, run: wire },
		API_SERVICE: {
			fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
				const body = await new Request(input, init).text();
				assert.ok(!body.includes("beforeDispatch"));
				admissions++;
				entered();
				await barrier;
				return admission();
			},
		},
	};
	const guard = () => {
		if (!active) throw new Error("revoked");
	};
	const invoke = (recheck: () => void, signal?: AbortSignal, maxRetries = 0) =>
		generateText({
			model: responsesModel(env, privateCapturedGuard(recheck)),
			prompt: "fixture",
			maxRetries,
			abortSignal: signal,
		});
	await withFetch(wire, async () => {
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
		assert.equal(sends, 1, `${route} positive adapter reaches selected wire`);
		active = false;
		await assert.rejects(invoke(guard), { phase: "before_dispatch" });
		await assert.rejects(
			invoke(async () => {}),
			{ phase: "before_dispatch" },
		);
		assert.equal(sends, 1);
		active = true;
		retryProbe = true;
		await assert.rejects(invoke(guard, undefined, 1), (error: any) => {
			assert.equal(error.name, "AI_RetryError");
			assert.equal(error.errors.length, 2);
			assert.equal(error.errors[0].statusCode, 503);
			assert.equal(error.lastError.phase, "before_dispatch");
			assert.equal(error.lastError.providerRequestSent, false);
			return true;
		});
		assert.equal(sends, 2, "first 503 was dispatched; the retry is fenced");
		retryProbe = false;
		const cancelled = new AbortController();
		env.API_SERVICE.fetch = async () => {
			admissions++;
			cancelled.abort(new Error("cancelled-after-billing"));
			return admission();
		};
		active = true;
		await assert.rejects(invoke(guard, cancelled.signal));
		assert.equal(sends, 2, `${route} billing does not bypass cancellation`);
		assert.ok(admissions >= 3);
	});
}

// Real SDK retries share the original private capture's clock.
for (const route of ["https", "binding"] as const) {
	const now = Date.now,
		time = now();
	let wires = 0,
		bills = 0;
	Date.now = () => time;
	const guard = privateCapturedGuard(() => {});
	const wire = async () => {
		wires++;
		Date.now = () => time + 600_001;
		return new Response("unknown-503", { status: 503 });
	};
	const env = {
		...baseEnv(route),
		AI: { fetch: wire },
		API_SERVICE: {
			fetch: async () => {
				bills++;
				return admission();
			},
		},
	};
	try {
		await withFetch(wire, async () => {
			await assert.rejects(
				generateText({
					model: responsesModel(env, guard),
					prompt: "fixture",
					maxRetries: 1,
				}),
				(error: any) => {
					assert.equal(error.name, "AI_RetryError");
					assert.equal(error.lastError.phase, "before_dispatch");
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
for (const route of ["https", "binding"] as const) {
	const pending = new Map<number, () => void>(),
		executions = new Map<number, string>(),
		sent = new Map<number, string>();
	const { decodeAiGatewayAttribution } =
		await import("@tedix/api-contract/schemas/ai-gateway-attribution");
	const wire = async (input: RequestInfo | URL, init?: RequestInit) => {
		const request = new Request(input, init),
			body = (await request.json()) as any;
		const metadata = request.headers.get("cf-aig-metadata")!;
		sent.set(
			body.max_output_tokens,
			decodeAiGatewayAttribution(JSON.parse(metadata).attribution)!
				.executionId!,
		);
		assert.ok(!metadata.includes("originToken"));
		assert.ok(!metadata.includes("objectId"));
		return completedResponse();
	};
	const env = {
		...baseEnv(route),
		AI: { fetch: wire },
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
	await withFetch(wire, async () => {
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
		assert.notEqual(sent.get(11), sent.get(22));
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
			for (status = 300; status < 400; status++) {
				const before = sends;
				await assert.rejects(
					generateText({ model, prompt: "hello", maxRetries: 0 }),
					new RegExp(`HTTP ${status}`),
				);
				assert.equal(sends, before + 1);
			}
		},
	);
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
