import { azureDirectExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { afterEach, expect, spyOn, test } from "bun:test";
import type { AssistantMessage, Context } from "@earendil-works/pi-ai";
import {
	modelCatalogConfig,
	modelCatalogEntry,
} from "@tedix/api-contract/test/model-catalog";
import {
	type OrganizationRunnerPolicy,
	platformRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import type {
	AuthorizeRuntimeInferenceResponse,
	AuthorizeWorkspaceInferenceInput,
	ReleaseInferenceReservationInput,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import type { InferenceAdmissionPort } from "./admission";
import { createWorkspaceModel } from "./model";
import { turnFailure, turnFailureReason } from "./turn-failure";
import {
	chooseFileSearch,
	chooseInvestigationFile,
} from "./workspace-investigation";
import { createAzureGatewayModel } from "./model-azure";
import {
	backgroundWorkspaceModel,
	catalogWorkspaceModels,
	configuredWorkspaceModels,
	defaultWorkspaceModelId,
	usesMemberRunnerForWorkspaceTurn,
} from "./model-catalog";
import type { WorkspaceModelEnv } from "./model-support";

const EXECUTION_ID = "00000000-0000-4000-8000-000000000001";

/** Admission that records each call and answers with `decide`. */
function admission(
	decide: (
		input: AuthorizeWorkspaceInferenceInput,
	) => AuthorizeRuntimeInferenceResponse = () => allowed(),
) {
	const authorized: AuthorizeWorkspaceInferenceInput[] = [];
	const released: ReleaseInferenceReservationInput[] = [];
	const port: InferenceAdmissionPort = {
		async authorize(input) {
			authorized.push(input);
			return decide(input);
		},
		async release(input) {
			released.push(input);
		},
		async recordGatewayUsage() {},
	};
	return { port, authorized, released };
}

function allowed(
	extra: Partial<
		Extract<AuthorizeRuntimeInferenceResponse, { allowed: true }>
	> = {},
): AuthorizeRuntimeInferenceResponse {
	const later = new Date(Date.now() + 60_000).toISOString();
	return {
		allowed: true,
		settlementMode: "managed",
		attributionVersion: 3,
		executionId: EXECUTION_ID,
		sendBefore: later,
		reservationId: "reservation-1",
		expiresAt: later,
		estimatedCredits: 3,
		...extra,
	};
}

afterEach(() => {
	spyOn(globalThis, "fetch").mockRestore();
});

function captureRequests(respond: () => Response) {
	const requests: Request[] = [];
	spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
		requests.push(new Request(input, init));
		return respond();
	});
	return requests;
}

function azureResponse(fields: { model?: string; usage?: unknown } = {}) {
	const event = {
		type: "response.completed",
		response: { id: "fixture", status: "completed", output: [], ...fields },
	};
	return new Response(`data: ${JSON.stringify(event)}\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

function providerRejection() {
	return Response.json(
		{ error: { message: "fixture response" } },
		{ status: 400 },
	);
}

test.each([
	{
		name: "Azure Responses",
		env: () => configuredEnv,
		modelId: "azure-openai/fixture-deployment",
		expected: { reasoning: { effort: "high" } },
	},
	{
		name: "Workers AI",
		env: () => ({
			...workersEnv,
			AI_GATEWAY_AUTO_ALLOWED_MODELS: "@cf/fixture/effort",
		}),
		modelId: "@cf/fixture/effort",
		expected: { reasoning_effort: "high" },
	},
	{
		name: "local OpenAI-compatible",
		env: {
			ENVIRONMENT: "development",
			TEDIX_LOCAL_DEMO_ENABLED: "true",
			TEDIX_LOCAL_INFERENCE_BACKEND: "local",
			TEDIX_LOCAL_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
			TEDIX_LOCAL_MODEL_IDS: "effort-model",
		},
		modelId: "local-openai/effort-model",
		expected: { reasoning_effort: "high" },
	},
	{
		name: "organization gateway",
		env: {},
		modelId: "gateway/team/effort",
		expected: { reasoning_effort: "high" },
	},
	{
		name: "OpenAI Responses",
		env: {},
		modelId: "openai/gpt-5",
		expected: { reasoning: { effort: "high" } },
	},
	{
		name: "Anthropic Messages",
		env: {},
		modelId: "anthropic/claude-opus-4-8",
		expected: {
			thinking: { type: "adaptive" },
			output_config: { effort: "high" },
		},
	},
	{
		name: "Gemini",
		env: {},
		modelId: "google/gemini-3.8-flash",
		expected: {
			generationConfig: { thinkingConfig: { thinkingLevel: "HIGH" } },
		},
	},
	{
		name: "Bedrock Converse",
		env: {},
		modelId: "aws-bedrock/openai.gpt-oss-120b-1:0",
		expected: { additionalModelRequestFields: { reasoning_effort: "high" } },
	},
])("$name sends selected effort and omits it for Default", async (row) => {
	const requests = captureRequests(providerRejection);
	const ownKey = /^(gateway|openai|anthropic|google|aws-bedrock)\//.test(
		row.modelId,
	);
	const admitted = admission(({ execution }) =>
		allowed(
			ownKey
				? {
						tenantPaid: true,
						providerKeyId: "key/effort",
						providerApiKey: "fixture-key",
						providerExecution:
							execution.provider === "aws-bedrock"
								? {
										...execution,
										providerResource: "111122223333",
										providerOrigin:
											"https://bedrock-runtime.eu-west-1.amazonaws.com",
									}
								: execution,
						providerAwsCredentials:
							execution.provider === "aws-bedrock"
								? {
										accessKeyId: "AKIAFIXTUREFIXTURE1",
										secretAccessKey: "fixture-secret-access-key",
									}
								: undefined,
					}
				: row.modelId.startsWith("local-openai/")
					? { settlementMode: "disabled", reservationId: null }
					: {},
		),
	);
	const model = createWorkspaceModel(
		typeof row.env === "function" ? row.env() : row.env,
		attribution,
		admitted.port,
		row.modelId,
		false,
		row.modelId.startsWith("gateway/")
			? "https://models.example/v1"
			: undefined,
	);
	await model.stream(context).result();
	await model.stream(context, { reasoningEffort: "high" }).result();
	// A local server is asked once whether it is Ollama.
	if (requests[0]?.url.endsWith("/api/version")) requests.shift();
	expect(requests).toHaveLength(2);
	const [unchanged, selected] = await Promise.all(
		requests.map((request) => request.json()),
	);
	for (const field of [
		"reasoning",
		"reasoning_effort",
		"thinking",
		"output_config",
		"generationConfig.thinkingConfig",
		"additionalModelRequestFields",
	])
		expect(unchanged).not.toHaveProperty(field);
	expect(selected).toMatchObject(row.expected);
});

test.each(["azure", "workers"] as const)(
	"%s repairs tool arguments on every replay without mutating history",
	async (provider) => {
		const args = {
			nested: ["before\uD800after", "\uDC00", "😀", null, 42],
			["key\uD800"]: true,
		};
		const assistant: AssistantMessage = {
			role: "assistant",
			api:
				provider === "azure" ? "azure-openai-responses" : "openai-completions",
			provider:
				provider === "azure"
					? "azure-openai-responses"
					: "cloudflare-workers-ai",
			model: provider === "azure" ? "fixture-deployment" : fixtureModelId,
			content: [
				{ type: "toolCall", id: "call_fixture", name: "read", arguments: args },
			],
			usage: {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			},
			stopReason: "toolUse",
			timestamp: 1,
		};
		const history: Context = {
			systemPrompt: context.systemPrompt,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Read" },
						{ type: "text", text: "Use the tool." },
					],
					timestamp: 0,
				},
				assistant,
				{
					role: "toolResult",
					toolCallId: "call_fixture",
					toolName: "read",
					content: [{ type: "text", text: "ok" }],
					isError: false,
					timestamp: 2,
				},
			],
		};
		const requests = captureRequests(
			provider === "workers" ? completion : azureResponse,
		);
		const model = createWorkspaceModel(
			provider === "azure" ? configuredEnv : workersEnv,
			attribution,
			admission().port,
		);
		const original = structuredClone(history);
		for (let turn = 0; turn < 2; turn++) {
			expect((await model.stream(history).result()).stopReason).toBe("stop");
			const body = (await requests[turn]!.json()) as {
				input?: Array<{ type: string; arguments?: string }>;
				messages?: Array<{
					content: unknown;
					tool_calls?: Array<{ function: { arguments: string } }>;
				}>;
			};
			if (provider === "workers")
				expect(body.messages!.map(({ content }) => content)).toEqual([
					context.systemPrompt,
					"Read\nUse the tool.",
					"",
					"ok",
				]);
			const serialized =
				provider === "azure"
					? body.input!.find((item) => item.type === "function_call")!
							.arguments!
					: body.messages!.find((item) => item.tool_calls)!.tool_calls![0]!
							.function.arguments;
			expect(JSON.parse(serialized)).toEqual({
				nested: ["before�after", "�", "😀", null, 42],
				"key�": true,
			});
			expect(history).toEqual(original);
		}
	},
);

test.each(["azure", "workers"] as const)(
	"%s lowers its output limit to what the last credits pay for",
	async (provider) => {
		const requests = captureRequests(
			provider === "workers" ? completion : azureResponse,
		);
		const model = createWorkspaceModel(
			provider === "azure" ? configuredEnv : workersEnv,
			attribution,
			admission(() => allowed({ maxOutputTokens: 1_100 })).port,
		);
		await model.stream(context).result();
		const body = (await requests[0]!.json()) as Record<string, unknown>;
		expect(
			body[provider === "azure" ? "max_output_tokens" : "max_tokens"],
		).toBe(1_100);
	},
);

test("Azure sends the screenshot as image input after image residency admission", async () => {
	const requests = captureRequests(providerRejection);
	const admitted = admission();
	const model = createAzureGatewayModel(
		configuredEnv,
		attribution,
		admitted.port,
		undefined,
		true,
	);
	const data = "iVBORw0KGgo=".repeat(512);
	await model
		.stream({
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Look" },
						{ type: "image", mimeType: "image/png", data },
					],
					timestamp: 0,
				},
			],
		})
		.result();
	expect(admitted.authorized[0]?.residencyModality).toBe("image");
	expect(admitted.authorized[0]?.estimatedInputTokens).toBeLessThan(4_500);
	const body = (await requests[0]!.json()) as { input: unknown[] };
	expect(body.input).toContainEqual(
		expect.objectContaining({
			role: "user",
			content: expect.arrayContaining([
				expect.objectContaining({
					type: "input_image",
					image_url: `data:image/png;base64,${data}`,
				}),
			]),
		}),
	);
});

test.each(["v1", "2025-03-01-preview"])(
	"the real Azure SDK uses GA Responses and stored BYOK with SDK version %s",
	async (apiVersion) => {
		const requests = captureRequests(providerRejection);
		const admitted = admission(() =>
			allowed({
				providerRate:
					apiVersion === "v1"
						? {
								rateVersionId: "rate-1",
								inputMicrousdPerMillion: 1_000_000,
								outputMicrousdPerMillion: 5_000_000,
								cacheReadMicrousdPerMillion: 50_000,
								cacheWriteMicrousdPerMillion: 1_250_000,
							}
						: undefined,
			}),
		);
		const model = createAzureGatewayModel(
			{ ...configuredEnv, AZURE_OPENAI_API_VERSION: apiVersion },
			attribution,
			admitted.port,
		);
		await model.stream(context).result();

		expect(requests).toHaveLength(1);
		const request = requests[0]!;
		expect(request.url).toBe(
			"https://gateway.ai.cloudflare.com/v1/fixture-account/fixture-gateway/azure-openai/fixture-resource/openai/v1/responses",
		);
		const cost = request.headers.get("cf-aig-custom-cost");
		if (apiVersion !== "v1") {
			expect(cost).toBeNull();
			return;
		}
		expect(JSON.parse(cost!)).toEqual({
			per_token_in: 0.000001,
			per_token_out: 0.000005,
			per_cache_read_token: 0.00000005,
			per_cache_write_token: 0.00000025,
		});
		expect(request.headers.has("api-key")).toBe(false);
		expect(request.headers.has("authorization")).toBe(false);
		expect(request.headers.get("cf-aig-authorization")).toBe(
			"Bearer fixture-token",
		);
		expect(request.headers.get("cf-aig-no-wholesale")).toBe("true");
		const gatewayMetadata = JSON.parse(request.headers.get("cf-aig-metadata")!);
		expect(gatewayMetadata).toMatchObject({
			surface: "workspace_object",
			workspaceId: attribution.workspaceId,
			orgId: attribution.organizationId,
		});
		expect(decodeAiGatewayAttribution(gatewayMetadata.attribution)).toEqual({
			runId: attribution.turnId,
			workItemId: "system:workspace_chat",
			executionId: EXECUTION_ID,
			billingReservationId: "reservation-1",
		});
		expect(admitted.authorized[0]?.execution).toMatchObject({
			provider: "azure-openai",
			apiKind: "azure-responses",
			requestModel: "fixture-deployment",
			providerResource: "fixture-resource",
		});
		// The provider refused the request, so its hold goes back at once.
		expect(admitted.released).toEqual([
			{
				organizationId: attribution.organizationId,
				reservationId: "reservation-1",
				reason: "provider_request_failed",
			},
		]);
		expect(await request.json()).toMatchObject({
			model: "fixture-deployment",
			stream: true,
		});
	},
);

const configuredEnv = {
	AZURE_OPENAI_RESOURCE: "fixture-resource",
	AZURE_CHAT_DEPLOYMENT: "fixture-deployment",
	AI_GATEWAY_ACCOUNT_ID: "fixture-account",
	AI_GATEWAY_LLM_ID: "fixture-gateway",
	CF_AI_GATEWAY_TOKEN: "fixture-token",
};

test("background calls use only the organization's admitted background model", () => {
	const platformRef = "azure-openai/fixture-deployment";
	const catalog = modelCatalogConfig([modelCatalogEntry(platformRef)], {
		defaults: { kernelRouteModelRef: platformRef },
	});
	const ownRef = "anthropic/fixture-title-model";
	const ownKey: OrganizationRunnerPolicy = {
		...platformRunnerPolicy,
		tedixCredits: "off",
		backgroundModelRef: ownRef,
		providers: {
			"key/anthropic": {
				name: "Anthropic",
				kind: "api_key",
				enabled: true,
				billing: "Own key",
				efforts: [],
				apiKey: { vendor: "anthropic", secretRef: "PROVIDER_ANTHROPIC_KEY" },
				chatProviders: ["anthropic"],
				models: { "fixture-title-model": {} },
			},
		},
	};
	expect(backgroundWorkspaceModel(configuredEnv, catalog, ownKey)).toEqual({
		ref: ownRef,
		modelId: ownRef,
	});
	// A chosen model the organization cannot pay for is skipped, never
	// replaced by the platform's Tedix-paid default.
	expect(
		backgroundWorkspaceModel(configuredEnv, catalog, {
			...ownKey,
			providers: {},
		}),
	).toBeNull();
	// No choice: the platform's default, while Tedix credits are on.
	expect(backgroundWorkspaceModel(configuredEnv, catalog, undefined)).toEqual({
		ref: platformRef,
		modelId: platformRef,
	});
	expect(
		backgroundWorkspaceModel(configuredEnv, catalog, {
			...platformRunnerPolicy,
			tedixCredits: "off",
		}),
	).toBeNull();
});

test("the Azure deployment is hidden when its gateway token is a placeholder", () => {
	expect(
		configuredWorkspaceModels({
			...configuredEnv,
			CF_AI_GATEWAY_TOKEN: "configured-via-private-overlay",
		}),
	).toEqual([]);
});

test.each([true, false])(
	"provider model and usage receipts survive the real SDK (usage=%s)",
	async (hasUsage) => {
		spyOn(globalThis, "fetch").mockImplementation(async () =>
			azureResponse({
				model: "fixture-provider-snapshot",
				usage: hasUsage
					? {
							input_tokens: 120,
							output_tokens: 15,
							total_tokens: 135,
							input_tokens_details: { cached_tokens: 40 },
						}
					: undefined,
			}),
		);
		const model = createAzureGatewayModel(
			configuredEnv,
			attribution,
			admission().port,
		);
		const message = await model.stream(context).result();
		expect(message.stopReason).toBe("stop");
		expect(model.responseMetadata?.()).toEqual({
			model: "fixture-provider-snapshot",
			usageReported: hasUsage,
		});
		if (hasUsage)
			expect(message.usage).toMatchObject({
				input: 80,
				cacheRead: 40,
				output: 15,
			});
	},
);

const fixtureModelId = "@cf/fixture/model-one";
const workersEnv = {
	AI_GATEWAY_ACCOUNT_ID: "fixture-account",
	AI_GATEWAY_LLM_ID: "fixture-gateway",
	CF_AI_GATEWAY_TOKEN: "fixture-token",
	AI_GATEWAY_AUTO_ALLOWED_MODELS: fixtureModelId,
};
const attribution = {
	organizationId: "fixture-org",
	workspaceId: "fixture-workspace",
	turnId: "fixture-turn",
	userId: "fixture-user",
};
const context = {
	systemPrompt: "Answer the question",
	messages: [{ role: "user" as const, content: "17 plus 25?", timestamp: 0 }],
};

function completion(usage?: unknown, inChoice = false) {
	const chunk = {
		id: "fixture-completion",
		object: "chat.completion.chunk",
		created: 0,
		model: "fixture-provider-snapshot",
		choices: [
			{
				index: 0,
				delta: { role: "assistant", content: "42" },
				finish_reason: "stop",
				...(inChoice && usage !== undefined ? { usage } : {}),
			},
		],
		...(!inChoice && usage !== undefined ? { usage } : {}),
	};
	return new Response(`data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`, {
		headers: { "Content-Type": "text/event-stream" },
	});
}

test("Workers AI selection requires both explicit exact models and an executable transport", () => {
	for (const overrides of [
		{ AI_GATEWAY_ACCOUNT_ID: undefined },
		{ AI_GATEWAY_LLM_ID: "configured-via-private-overlay" },
		{ CF_AI_GATEWAY_TOKEN: "configured-via-private-overlay" },
		{ AI_GATEWAY_AUTO_ALLOWED_MODELS: undefined },
	]) {
		expect(configuredWorkspaceModels({ ...workersEnv, ...overrides })).toEqual(
			[],
		);
	}
	expect(
		configuredWorkspaceModels({
			...workersEnv,
			AI_GATEWAY_AUTO_ALLOWED_MODELS: ` ${fixtureModelId}, ,@cf/fixture/model-two,${fixtureModelId},`,
		}),
	).toEqual([
		{ id: fixtureModelId, label: `Workers AI: ${fixtureModelId}` },
		{ id: "@cf/fixture/model-two", label: "Workers AI: @cf/fixture/model-two" },
	]);
	const { port } = admission();
	const combinedEnv = { ...configuredEnv, ...workersEnv };
	expect(createWorkspaceModel(combinedEnv, attribution, port).id).toBe(
		"azure-openai/fixture-deployment",
	);
	expect(
		createWorkspaceModel(combinedEnv, attribution, port, fixtureModelId).id,
	).toBe(fixtureModelId);
	expect(() => createWorkspaceModel({}, attribution, port)).toThrow(
		"No model is configured",
	);
	for (const modelId of ["@cf/fixture/not-allowed", "", "auto"])
		expect(() =>
			createWorkspaceModel(workersEnv, attribution, port, modelId),
		).toThrow("not configured");
});

test("workspace Azure sends to the admitted tenant deployment and records direct usage with no platform wiring", async () => {
	const deployment = "fixture-org-deployment";
	const ref = `azure-openai/${deployment}`;
	const entry = modelCatalogEntry(ref, { payer: "tenant" });
	expect(catalogWorkspaceModels({}, [entry])).toMatchObject([
		{ id: ref, label: entry.label },
	]);
	const admitted = admission(() =>
		allowed({
			tenantPaid: true,
			reservationId: null,
			providerKeyId: "key/azure-openai",
			providerApiKey: "fixture-key",
			providerExecution: azureDirectExecutionIdentity(
				deployment,
				"azure-responses",
				"fixture-org",
			),
		}),
	);
	const usage = spyOn(
		Object.assign(admitted.port, {
			async recordProviderKeyUsage() {},
		}),
		"recordProviderKeyUsage",
	);
	const sent = captureRequests(() =>
		azureResponse({ usage: { input_tokens: 7, output_tokens: 3 } }),
	);
	const result = await createWorkspaceModel({}, attribution, admitted.port, ref)
		.stream(context)
		.result();
	expect(result.stopReason).toBe("stop");
	expect(admitted.authorized[0]?.execution).toMatchObject({
		transportKind: "direct-https",
		requestModel: deployment,
		gatewayId: null,
	});
	expect(sent).toHaveLength(1);
	expect(sent[0]!.url).toBe(
		"https://fixture-org.openai.azure.com/openai/v1/responses",
	);
	expect(sent[0]!.headers.get("api-key")).toBe("fixture-key");
	expect(sent[0]!.headers.has("cf-aig-authorization")).toBe(false);
	expect(usage).toHaveBeenCalledWith(
		expect.objectContaining({
			executionId: EXECUTION_ID,
			inputTokens: 7,
			outputTokens: 3,
		}),
	);
});

test.each(["@cf/a/b,@cf/fixture/*", `${fixtureModelId}\n`])(
	"rejects malformed deployment model policies: %j",
	(raw) => {
		expect(() =>
			configuredWorkspaceModels({
				...workersEnv,
				AI_GATEWAY_AUTO_ALLOWED_MODELS: raw,
			}),
		).toThrow("allowlist");
	},
);

test("local direct workspace chat admits once and preserves native tool calls", async () => {
	const admitted = admission();
	let calls = 0;
	const run = async (model: string, input: unknown, options: unknown) => {
		calls++;
		expect(admitted.authorized).toHaveLength(calls);
		expect(model).toBe(fixtureModelId);
		expect(input).toMatchObject({ stream: false, max_tokens: 99 });
		expect(options).toBeUndefined();
		if (calls === 2) throw new Error("provider connection closed");
		return {
			choices: [
				{
					message: {
						content: "42",
						tool_calls: [
							{
								id: "provider-tool",
								function: { name: "lookup", arguments: '{"number":42}' },
							},
						],
					},
				},
			],
			usage: { prompt_tokens: 17, completion_tokens: 5 },
		};
	};
	const env = {
		...workersEnv,
		AI: { run } as unknown as WorkspaceModelEnv["AI"],
		AI_GATEWAY_LLM_ID: "",
		TEDIX_LOCAL_WORKERS_AI_ROUTE: "direct",
		ENVIRONMENT: "development",
	};
	expect(
		configuredWorkspaceModels({ ...env, ENVIRONMENT: "production" }),
	).toEqual([]);
	const model = createWorkspaceModel(env, attribution, admitted.port);
	const result = await model.stream(context, { maxTokens: 99 }).result();
	expect(result.stopReason).toBe("toolUse");
	expect(result.content).toContainEqual({
		type: "toolCall",
		id: expect.stringMatching(/^call_/),
		name: "lookup",
		arguments: { number: 42 },
	});
	expect(admitted.authorized[0]?.execution).toMatchObject({
		gatewayAccountId: env.AI_GATEWAY_ACCOUNT_ID,
		gatewayId: null,
		transportKind: "workers-ai-binding",
	});
	expect(model.responseMetadata?.().usageReported).toBe(true);
	expect(
		(await model.stream(context, { maxTokens: 99 }).result()).stopReason,
	).toBe("error");
	expect(calls).toBe(2);
	expect(admitted.authorized).toHaveLength(2);
});

test("a local vision model streams an attached image through admission to loopback", async () => {
	const env = {
		ENVIRONMENT: "development",
		TEDIX_LOCAL_DEMO_ENABLED: "true",
		TEDIX_LOCAL_INFERENCE_BACKEND: "local",
		TEDIX_LOCAL_MODEL_BASE_URL: "http://127.0.0.1:11434/v1",
		TEDIX_LOCAL_MODEL_IDS: "test-org/test-model",
		TEDIX_LOCAL_MODEL_API_KEY: "fixture-key",
	};
	const ref = "local-openai/test-org/test-model";
	const entry = modelCatalogEntry(ref);
	expect(catalogWorkspaceModels(env, [entry])).toMatchObject([
		{ id: ref, label: entry.label },
	]);
	expect(
		catalogWorkspaceModels({ ...env, ENVIRONMENT: "production" }, [entry]),
	).toEqual([]);
	const admitted = admission(() =>
		allowed({ settlementMode: "disabled", reservationId: null }),
	);
	const requests = captureRequests(completion);
	const model = createWorkspaceModel(
		env,
		attribution,
		admitted.port,
		ref,
		true,
	);
	const data = "/9j/2Q==";
	const reply = await model
		.stream({
			...context,
			messages: [
				{
					role: "user",
					content: [
						{ type: "text", text: "Read this photo." },
						{ type: "image", mimeType: "image/jpeg", data },
					],
					timestamp: 0,
				},
			],
		})
		.result();
	expect(reply.content).toContainEqual({ type: "text", text: "42" });
	expect(admitted.authorized[0]?.execution).toMatchObject({
		provider: "local-openai",
		requestModel: "test-org/test-model",
		providerOrigin: "http://127.0.0.1:11434",
		gatewayAccountId: null,
		transportKind: "loopback",
	});
	const chats = requests.filter(({ url }) => !url.endsWith("/api/version"));
	expect(chats).toHaveLength(1);
	const [sent] = chats;
	expect(sent?.redirect).toBe("manual");
	expect(sent?.url).toBe(`${env.TEDIX_LOCAL_MODEL_BASE_URL}/chat/completions`);
	expect(sent?.headers.get("authorization")).toBe("Bearer fixture-key");
	expect(sent?.headers.has("cf-aig-metadata")).toBe(false);
	expect(await sent?.json()).toMatchObject({
		model: "test-org/test-model",
		stream: true,
		messages: expect.arrayContaining([
			{
				role: "user",
				content: [
					{ type: "text", text: "Read this photo." },
					{
						type: "image_url",
						image_url: { url: `data:image/jpeg;base64,${data}` },
					},
				],
			},
		]),
	});
});

test("local gateway failure never dispatches directly or retries the request", async () => {
	const admitted = admission();
	let gatewayCalls = 0;
	let directCalls = 0;
	const env = {
		...workersEnv,
		AI: {
			async fetch() {
				gatewayCalls++;
				return new Response("Gateway unavailable", { status: 503 });
			},
			async run() {
				directCalls++;
				throw new Error("unexpected direct invocation");
			},
		} as unknown as WorkspaceModelEnv["AI"],
		AI_GATEWAY_BINDING_PROVIDERS: "workers-ai",
		TEDIX_LOCAL_WORKERS_AI_ROUTE: "gateway",
		ENVIRONMENT: "development",
	};
	const model = createWorkspaceModel(env, attribution, admitted.port);
	expect((await model.stream(context).result()).stopReason).toBe("error");
	expect(gatewayCalls).toBe(1);
	expect(directCalls).toBe(0);
	expect(admitted.authorized).toHaveLength(1);
	expect(admitted.authorized[0]?.execution.gatewayId).toBe(
		env.AI_GATEWAY_LLM_ID,
	);
});

test.each(["https", "binding"] as const)(
	"real Completions SDK routes %s transport with gateway-only authentication",
	async (kind) => {
		const requests: Request[] = [];
		const send = async (input: RequestInfo | URL, init?: RequestInit) => {
			requests.push(new Request(input, init));
			return completion({
				prompt_tokens: 120,
				completion_tokens: 15,
				cached_tokens: 40,
			});
		};
		const network = spyOn(globalThis, "fetch").mockImplementation(send);
		const env: WorkspaceModelEnv =
			kind === "binding"
				? {
						AI: { fetch: send } as unknown as NonNullable<
							WorkspaceModelEnv["AI"]
						>,
						...workersEnv,
						CF_AI_GATEWAY_TOKEN: undefined,
						AI_GATEWAY_BINDING_PROVIDERS: "workers-ai",
					}
				: workersEnv;
		const admitted = admission();
		const model = createWorkspaceModel(
			env,
			attribution,
			admitted.port,
			fixtureModelId,
		);
		const message = await model.stream(context, { maxTokens: 99 }).result();
		expect(message.stopReason).toBe("stop");
		expect(requests).toHaveLength(1);
		if (kind === "binding") expect(network).not.toHaveBeenCalled();
		const request = requests[0]!;
		expect(request.url).toBe(
			kind === "binding"
				? "https://workers-binding.ai/ai-gateway/gateways/fixture-gateway/workers-ai/v1/chat/completions"
				: "https://gateway.ai.cloudflare.com/v1/fixture-account/fixture-gateway/workers-ai/v1/chat/completions",
		);
		expect(request.headers.has("authorization")).toBe(false);
		expect(request.headers.has("api-key")).toBe(false);
		expect(request.headers.has("x-api-key")).toBe(false);
		expect(request.headers.get("cf-aig-authorization")).toBe(
			`Bearer ${kind === "binding" ? "cloudflare-gateway-binding" : "fixture-token"}`,
		);
		expect(admitted.authorized).toHaveLength(1);
		expect(admitted.authorized[0]?.execution).toMatchObject({
			provider: "workers-ai",
			requestModel: fixtureModelId,
			transportKind: kind === "binding" ? "gateway-binding" : "gateway-https",
		});
		expect(admitted.released).toEqual([]);
		if (kind === "binding") return;

		expect(message.content).toEqual([{ type: "text", text: "42" }]);
		expect(message.usage).toMatchObject({
			input: 80,
			output: 15,
			cacheRead: 40,
		});
		expect(model.responseMetadata?.()).toEqual({
			model: "fixture-provider-snapshot",
			usageReported: true,
		});
		expect(request.headers.get("cf-aig-no-wholesale")).toBe("true");
		expect(JSON.parse(request.headers.get("cf-aig-metadata")!)).toMatchObject({
			surface: "workspace_object",
			workspaceId: attribution.workspaceId,
			orgId: attribution.organizationId,
		});
		expect(admitted.authorized[0]).toMatchObject({
			organizationId: attribution.organizationId,
			turnId: attribution.turnId,
			userId: attribution.userId,
			estimatedOutputTokens: 99,
		});
		const body = await request.json();
		expect(body).toMatchObject({
			model: fixtureModelId,
			stream: true,
			stream_options: { include_usage: true },
		});
		expect(body.max_tokens ?? body.max_completion_tokens).toBe(99);
		expect(body).not.toHaveProperty("store");
		expect(body).not.toHaveProperty("prompt_cache_retention");
	},
);

test.each([
	[{ prompt_tokens: 0, completion_tokens: 0 }, false, true],
	[{ prompt_tokens: 8, completion_tokens: 2 }, true, true],
	[{ prompt_tokens: -1, completion_tokens: 2 }, false, false],
	[{ prompt_tokens: 4 }, false, false],
	[{ prompt_tokens: "4", completion_tokens: 2 }, false, false],
] as const)(
	"preserves real usage presence for flat and choice usage (%j,choice=%s)",
	async (usage, inChoice, reported) => {
		spyOn(globalThis, "fetch").mockImplementation(async () =>
			completion(usage, inChoice),
		);
		const model = createWorkspaceModel(
			workersEnv,
			attribution,
			admission().port,
			fixtureModelId,
		);
		await model.stream(context).result();
		expect(model.responseMetadata?.()).toEqual({
			model: "fixture-provider-snapshot",
			usageReported: reported,
		});
		if (inChoice) {
			// A missing receipt on the next stream must not inherit the previous one.
			spyOn(globalThis, "fetch").mockImplementation(async () => completion());
			await model.stream(context).result();
			expect(model.responseMetadata?.().usageReported).toBe(false);
		}
	},
);

test("the workspace chat offers the published catalog in its order and names", () => {
	const env = {
		...configuredEnv,
		...workersEnv,
		AI_GATEWAY_AUTO_ALLOWED_MODELS: `${fixtureModelId},@cf/fixture/model-two,@cf/fixture/model-three`,
	};
	expect(
		catalogWorkspaceModels(env, [
			modelCatalogEntry("workers-ai/@cf/fixture/model-two", {
				label: "Model Two",
				reasoningEfforts: ["low", "high"],
			}),
			modelCatalogEntry("cloudflare/auto", { label: "Auto" }),
			modelCatalogEntry("azure-openai/fixture-deployment", {
				label: "Fixture Chat",
				reasoning: false,
				reasoningEfforts: undefined,
			}),
			modelCatalogEntry(`workers-ai/${fixtureModelId}`, {
				label: "Hidden One",
				hidden: true,
			}),
			modelCatalogEntry("workers-ai/@cf/fixture/model-three", {
				label: "Old Three",
				lifecycle: "superseded",
			}),
			modelCatalogEntry("workers-ai/@cf/fixture/not-allowed", {
				label: "Not runnable here",
			}),
		]),
	).toEqual([
		{
			id: "@cf/fixture/model-two",
			label: "Model Two",
			reasoningEfforts: ["low", "high"],
		},
		{ id: "azure-openai/fixture-deployment", label: "Fixture Chat" },
	]);
	expect(catalogWorkspaceModels(env, [])).toEqual([]);
});

test("a credit refusal is exposed to chat without retrying admission or contacting the provider", async () => {
	const requests = captureRequests(completion);
	const admitted = admission(() => ({
		allowed: false,
		code: "member_monthly_credit_cap_reached",
		entitlement: null,
	}));
	const model = createWorkspaceModel(workersEnv, attribution, admitted.port);
	expect((await model.stream(context).result()).stopReason).toBe("error");
	expect(requests).toHaveLength(0);
	expect(admitted.authorized).toHaveLength(1);
	expect(admitted.released).toEqual([]);
	expect(model.admissionRefusal?.()).toContain(
		"(member_monthly_credit_cap_reached)",
	);
});

test("a refusal names the conversation's length only when a new chat would fit", async () => {
	captureRequests(completion);
	const detail =
		"Only 15 credits are left under the monthly pay-as-you-go limit of €1, and this needs at least 19. An organization owner can raise the limit or buy a credit pack in Billing. On Settings > Providers, they can add the organization's own API key, or turn Tedix credits off so chat uses Claude Code on your own computer. The pay-as-you-go limit starts again on January 27, 2027 (UTC).";
	const refusal = async (earlier: Context["messages"], leftCredits: number) => {
		const admitted = admission(() => ({
			allowed: false,
			code: "monthly_credit_limit_reached",
			message: detail,
			shortfall: { leftCredits, neededCredits: 19, outputCredits: 2 },
			entitlement: null,
		}));
		const model = createWorkspaceModel(workersEnv, attribution, admitted.port);
		await model
			.stream({
				systemPrompt: "Be brief.",
				messages: [
					...earlier,
					{ role: "user", content: "Hello", timestamp: 3 },
				],
			})
			.result();
		// What the chat shows, after its check for text written for a person.
		return turnFailure(model.admissionRefusal?.() ?? "").error;
	};
	const earlier: Context["messages"] = [
		{
			role: "user",
			content: "An earlier question. ".repeat(4_000),
			timestamp: 1,
		},
	];
	const long = await refusal(earlier, 15);
	expect(long).toContain("This conversation is long");
	expect(long).toContain("Start a new chat");
	expect(long).toEndWith(detail);
	const short = await refusal([], 15);
	expect(short).not.toContain("conversation");
	expect(short).toEndWith(detail);
	expect(await refusal(earlier, 1)).not.toContain("conversation");
});

test("the default resolves a Workers AI catalog ref and falls back when the chosen model is unavailable", () => {
	const offered = [
		{ id: "azure-openai/gpt-6.1-sol", label: "Sol" },
		{ id: "@cf/fixture/model-two", label: "Model Two" },
	];
	expect(
		defaultWorkspaceModelId(offered, "workers-ai/@cf/fixture/model-two"),
	).toBe("@cf/fixture/model-two");
	expect(defaultWorkspaceModelId(offered, "azure-openai/not-offered")).toBe(
		"azure-openai/gpt-6.1-sol",
	);
});

test.each(["expired admission", "network failure"] as const)(
	"a request that cannot be sent (%s) releases its hold",
	async (failure) => {
		const network = spyOn(globalThis, "fetch").mockImplementation(async () => {
			throw new TypeError("network down");
		});
		const expired = failure === "expired admission";
		const admitted = expired
			? admission(() => allowed({ sendBefore: "2000-01-01T00:00:00.000Z" }))
			: admission();
		const model = createWorkspaceModel(workersEnv, attribution, admitted.port);
		expect((await model.stream(context).result()).stopReason).toBe("error");
		if (expired) {
			expect(network).not.toHaveBeenCalled();
		} else {
			expect(network).toHaveBeenCalled();
			expect(model.admissionRefusal?.()).toBeNull();
		}
		expect(admitted.released).toEqual([
			{
				organizationId: attribution.organizationId,
				reservationId: "reservation-1",
				reason: "provider_request_not_sent",
			},
		]);
	},
);

const workersOwnKeyModelId = "@cf/fixture/own-key";

function workersOwnKeyDecision(reservationId: string | null = null) {
	return allowed({
		reservationId,
		tenantPaid: true,
		providerKeyId: "key/workers-ai",
		providerApiKey: "fixture-tenant-token",
		providerExecution: {
			provider: "workers-ai",
			requestModel: workersOwnKeyModelId,
			gatewayAccountId: null,
			gatewayId: null,
			transportKind: "direct-https",
			apiKind: "workers-ai-chat",
			providerResource: "tenantaccount1",
			providerOrigin: "https://api.cloudflare.com",
			deployment: null,
		},
	});
}

test("an own-key Workers AI reply that cannot be read releases its hold as failed", async () => {
	spyOn(globalThis, "fetch").mockImplementation(
		async () => new Response("not json", { status: 200 }),
	);
	const admitted = admission(() => workersOwnKeyDecision("reservation-1"));
	const model = createWorkspaceModel(
		{},
		attribution,
		admitted.port,
		workersOwnKeyModelId,
		false,
		undefined,
		true,
	);
	const message = await model.stream(context).result();
	expect(message.stopReason).toBe("error");
	expect(admitted.released).toEqual([
		{
			organizationId: attribution.organizationId,
			reservationId: "reservation-1",
			reason: "provider_request_failed",
		},
	]);
});

test("a guest tedi turn names the tedi to admission and the gateway", async () => {
	const requests = captureRequests(completion);
	const admitted = admission();
	const call = { ...attribution, tediId: "fixture-tedi", userId: null };
	const model = createWorkspaceModel(
		workersEnv,
		call,
		admitted.port,
		fixtureModelId,
	);
	await model.stream(context).result();
	expect(admitted.authorized[0]).toMatchObject({
		tediId: "fixture-tedi",
		userId: null,
	});
	expect(
		JSON.parse(requests[0]!.headers.get("cf-aig-metadata")!),
	).toMatchObject({
		tediId: "fixture-tedi",
		orgId: attribution.organizationId,
	});
});

test("offers every Azure entry of the catalog and runs a tedi turn on the chat default's own deployment", async () => {
	const offered = catalogWorkspaceModels(configuredEnv, [
		modelCatalogEntry("azure-openai/fixture-deployment", { label: "First" }),
		modelCatalogEntry("azure-openai/fixture-second", { label: "Second" }),
	]);
	expect(offered).toMatchObject([
		{ id: "azure-openai/fixture-deployment", label: "First" },
		{ id: "azure-openai/fixture-second", label: "Second" },
	]);
	// A turn that names no model, answered by a picked tedi.
	const modelId = defaultWorkspaceModelId(
		offered,
		"azure-openai/fixture-second",
	);
	const requests = captureRequests(azureResponse);
	const admitted = admission();
	const model = createWorkspaceModel(
		configuredEnv,
		attribution,
		admitted.port,
		modelId,
	);
	await model.stream(context).result();
	expect(await requests[0]?.json()).toMatchObject({ model: "fixture-second" });
	expect(admitted.authorized[0]?.execution).toMatchObject({
		provider: "azure-openai",
		requestModel: "fixture-second",
	});
});

function bedrockResponse(cacheUsage = {}) {
	return Response.json({
		output: { message: { role: "assistant", content: [{ text: "42" }] } },
		stopReason: "end_turn",
		usage: { inputTokens: 9, outputTokens: 2, ...cacheUsage },
	});
}

test("workspace Bedrock streams on the tenant key without platform settings and records usage", async () => {
	const modelId = "aws-bedrock/us.amazon.nova-micro-v1:0";
	const providerOrigin = "https://bedrock-runtime.eu-west-1.amazonaws.com";
	const admitted = admission(({ execution }) => {
		expect(execution).toMatchObject({
			provider: "aws-bedrock",
			transportKind: "direct-https",
			gatewayAccountId: null,
			gatewayId: null,
		});
		return allowed({
			reservationId: null,
			tenantPaid: true,
			providerKeyId: "key/bedrock",
			providerExecution: {
				...execution,
				providerResource: "111122223333",
				providerOrigin,
			},
			providerAwsCredentials: {
				accessKeyId: "AKIAFIXTUREFIXTURE1",
				secretAccessKey: "fixture-secret-access-key",
			},
		});
	});
	const usage = spyOn(admitted.port, "recordGatewayUsage");
	const send = spyOn(globalThis, "fetch").mockImplementation(
		async (input, init) => {
			const request = new Request(input, init);
			expect(request.url).toBe(
				`${providerOrigin}/model/us.amazon.nova-micro-v1%3A0/converse`,
			);
			expect(request.redirect).toBe("manual");
			expect(request.headers.get("authorization")).toMatch(
				/Credential=AKIAFIXTUREFIXTURE1\/\d+\/eu-west-1\/bedrock\//,
			);
			expect(
				[...request.headers.keys()].some((header) =>
					header.startsWith("cf-aig-"),
				),
			).toBe(false);
			return bedrockResponse({
				cacheReadInputTokens: 3,
				cacheWriteInputTokens: 2,
			});
		},
	);
	const env = {};
	expect(
		catalogWorkspaceModels(env, [
			modelCatalogEntry(modelId, { label: "Tenant Bedrock", payer: "tenant" }),
			modelCatalogEntry("aws-bedrock/amazon.nova-pro-v1:0", { payer: "tedix" }),
		]),
	).toMatchObject([{ id: modelId, label: "Tenant Bedrock" }]);
	const model = createWorkspaceModel(env, attribution, admitted.port, modelId);
	const result = await model.stream(context).result();
	expect(result.stopReason).toBe("stop");
	expect(JSON.stringify(result.content)).toContain("42");
	expect(send).toHaveBeenCalledTimes(1);
	expect(usage).toHaveBeenCalledWith(
		expect.objectContaining({
			organizationId: "fixture-org",
			executionId: EXECUTION_ID,
			success: true,
			usage: {
				inputTokens: 14,
				outputTokens: 2,
				cacheReadTokens: 3,
				cacheWriteTokens: 2,
			},
		}),
	);
});

function geminiResponse() {
	const chunk = {
		candidates: [
			{
				content: { role: "model", parts: [{ text: "42" }] },
				finishReason: "STOP",
			},
		],
		usageMetadata: { promptTokenCount: 9, candidatesTokenCount: 2 },
		modelVersion: "gemini-3.8-flash",
	};
	return new Response(`data: ${JSON.stringify(chunk)}\r\n\r\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

function workersAiResponse() {
	return Response.json({
		choices: [{ message: { content: "42" }, finish_reason: "stop" }],
		usage: { prompt_tokens: 9, completion_tokens: 2 },
	});
}

const ownKeyChats = [
	{
		provider: "Bedrock",
		env: workersEnv,
		modelId: "aws-bedrock/us.amazon.nova-micro-v1:0",
		ownKey: false,
		respond: bedrockResponse,
		paid: () =>
			allowed({
				tenantPaid: true,
				providerKeyId: "key-1",
				providerExecution: {
					provider: "aws-bedrock",
					requestModel: "us.amazon.nova-micro-v1:0",
					gatewayAccountId: "fixture-account",
					gatewayId: "fixture-gateway",
					transportKind: "gateway-https",
					apiKind: "bedrock-converse",
					providerResource: "111122223333",
					providerOrigin: "https://bedrock-runtime.eu-west-1.amazonaws.com",
					deployment: "us.amazon.nova-micro-v1:0",
				},
				providerAwsCredentials: {
					accessKeyId: "AKIAFIXTUREFIXTURE1",
					secretAccessKey: "fixture-secret-access-key",
				},
			}),
		url: "https://gateway.ai.cloudflare.com/v1/fixture-account/fixture-gateway/aws-bedrock/bedrock-runtime/eu-west-1/model/us.amazon.nova-micro-v1%3A0/converse",
		expectHeaders: (headers: Headers) =>
			expect(headers.get("authorization")).toContain("AWS4-HMAC-SHA256"),
		refusal: "own Amazon Bedrock key",
	},
	{
		provider: "Gemini direct",
		env: {},
		modelId: "google/gemini-3.8-flash",
		ownKey: false,
		respond: geminiResponse,
		paid: (input: AuthorizeWorkspaceInferenceInput) =>
			allowed({
				tenantPaid: true,
				providerKeyId: "key/google",
				providerExecution: input.execution,
				providerApiKey: "fixture-google-org-key",
			}),
		execution: {
			provider: "google-ai-studio",
			requestModel: "gemini-3.8-flash",
			transportKind: "direct-https",
		},
		url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash:streamGenerateContent",
		expectHeaders: (headers: Headers) => {
			expect(headers.get("x-goog-api-key")).toBe("fixture-google-org-key");
			expect(headers.get("cf-aig-collect-log")).toBeNull();
			expect(headers.get("cf-aig-authorization")).toBeNull();
		},
	},
	{
		provider: "Workers AI",
		// No platform account, `AI` binding or gateway.
		env: {},
		modelId: workersOwnKeyModelId,
		ownKey: true,
		respond: workersAiResponse,
		paid: () => workersOwnKeyDecision(),
		url: "https://api.cloudflare.com/client/v4/accounts/tenantaccount1/ai/v1/chat/completions",
		expectHeaders: (headers: Headers) => {
			expect(headers.get("authorization")).toBe("Bearer fixture-tenant-token");
			expect(headers.has("cf-aig-authorization")).toBe(false);
		},
		refusal: null,
	},
];

test.each(ownKeyChats)(
	"$provider chat runs on the organization's own key and is refused without it",
	async (row) => {
		const requests = captureRequests(row.respond);
		const usage: unknown[] = [];
		const admitted = admission(row.paid);
		admitted.port.recordGatewayUsage = async (input) => {
			usage.push(input);
		};
		admitted.port.recordProviderKeyUsage = async (input) => {
			usage.push(input);
		};
		const pick = (port: InferenceAdmissionPort) =>
			createWorkspaceModel(
				row.env,
				attribution,
				port,
				row.modelId,
				false,
				undefined,
				row.ownKey,
			);
		expect(await pick(admitted.port).stream(context).result()).toMatchObject({
			stopReason: "stop",
			content: expect.arrayContaining([{ type: "text", text: "42" }]),
		});
		expect(requests).toHaveLength(1);
		const sent = requests[0]!;
		expect(sent.url.split("?")[0]).toBe(row.url);
		row.expectHeaders(sent.headers);
		if (row.provider === "Bedrock") {
			expect(
				decodeAiGatewayAttribution(
					JSON.parse(sent.headers.get("cf-aig-metadata")!).attribution,
				)?.executionId,
			).toBe(EXECUTION_ID);
		}
		if (row.provider === "Gemini direct") {
			// Gemini admission returns the requested identity, rather than a canned one.
			expect(admitted.authorized[0]?.execution).toMatchObject(row.execution!);
			expect(usage).toEqual([
				expect.objectContaining({
					executionId: EXECUTION_ID,
					success: true,
					usage: expect.objectContaining({ inputTokens: 9, outputTokens: 2 }),
				}),
			]);
		}
		if (row.provider === "Workers AI") {
			// Offered with no Tedix binding or gateway, unlike a Tedix-paid entry.
			expect(
				catalogWorkspaceModels(row.env, [
					modelCatalogEntry(`workers-ai/${workersOwnKeyModelId}`, {
						label: "Own key",
						payer: "tenant",
					}),
					modelCatalogEntry("workers-ai/@cf/fixture/tedix", {
						label: "Tedix",
						payer: "tedix",
					}),
				]),
			).toMatchObject([{ id: workersOwnKeyModelId, label: "Own key" }]);
			expect(usage).toEqual([
				expect.objectContaining({
					organizationId: "fixture-org",
					executionId: EXECUTION_ID,
					inputTokens: 9,
					outputTokens: 2,
				}),
			]);
		}
		expect(admitted.released).toHaveLength(0);

		if (row.refusal === undefined) return;
		const tedix = admission();
		const refused = pick(tedix.port);
		expect((await refused.stream(context).result()).stopReason).toBe("error");
		expect(requests).toHaveLength(1);
		expect(tedix.released).toHaveLength(1);
		if (row.refusal)
			expect(refused.admissionRefusal?.()).toContain(row.refusal);
	},
);

test("credits off runs the member runner only for an unpicked model, keeps an explicit gateway pick on tenant admission, and refuses an unavailable one", async () => {
	expect(usesMemberRunnerForWorkspaceTurn(true, false)).toBe(true);
	expect(usesMemberRunnerForWorkspaceTurn(true, true)).toBe(false);
	expect(usesMemberRunnerForWorkspaceTurn(false, false)).toBe(false);

	const gatewayBaseUrl = "https://models.example/v1";
	const requests = captureRequests(completion);
	const pick = (admitted: ReturnType<typeof admission>) =>
		createWorkspaceModel(
			workersEnv,
			attribution,
			admitted.port,
			"gateway/fixture/model",
			false,
			`${gatewayBaseUrl}///`,
		);
	const kept = admission((input) =>
		allowed({
			tenantPaid: true,
			providerKeyId: "key/gateway",
			providerApiKey: "fixture-gateway-key",
			providerExecution: input.execution,
		}),
	);
	await pick(kept).stream(context).result();
	expect(kept.authorized[0]?.execution).toMatchObject({
		provider: "tenant",
		apiKind: "tenant-chat",
		requestModel: "gateway/fixture/model",
		providerOrigin: "https://models.example",
	});
	expect(requests.map(({ url }) => url)).toEqual([
		`${gatewayBaseUrl}/chat/completions`,
	]);

	const unavailable = admission(() => ({
		allowed: false,
		code: "provider_key_unavailable",
		entitlement: null,
	}));
	const refused = pick(unavailable);
	const result = await refused.stream(context).result();
	expect(result.stopReason).toBe("error");
	expect(requests).toHaveLength(1);
	expect(refused.admissionRefusal?.()).toContain(
		"own provider key could not be used",
	);
	expect(refused.admissionRefusal?.()).toContain("(provider_key_unavailable)");
});

test("a reply names the organization's own provider and why it failed", async () => {
	const said = async (status: number, message: string) => {
		captureRequests(() => Response.json({ error: { message } }, { status }));
		let failed: string | undefined;
		const model = createWorkspaceModel(
			workersEnv,
			{
				...attribution,
				onOwnProviderAnswer: (error) => (failed = error?.message),
			},
			admission((input) =>
				allowed({
					tenantPaid: true,
					providerKeyId: "key/gateway",
					providerApiKey: "fixture-gateway-key",
					providerExecution: input.execution,
				}),
			).port,
			"gateway/fixture/vendor/model",
			false,
			"https://models.example/v1",
		);
		const reply = await model.stream(context).result();
		expect(reply.stopReason).toBe("error");
		return turnFailure(failed ?? "").error;
	};
	expect(await said(401, "Incorrect API key provided")).toContain(
		"refused your organization's key",
	);
	expect(
		await said(429, "You exceeded your current quota: insufficient_quota"),
	).toContain("no credit or quota left");
	expect(await said(404, "The model `vendor/model` does not exist")).toContain(
		'does not offer the model "vendor/model" any more',
	);
});

test("a Gemini gateway turn returns the tool call signature it was given", async () => {
	const call = {
		index: 0,
		id: "call-1",
		type: "function",
		function: { name: "lookup", arguments: "{}" },
		extra_content: { google: { thought_signature: "signed" } },
	};
	const event = {
		choices: [
			{ index: 0, delta: { tool_calls: [call] }, finish_reason: "tool_calls" },
		],
	};
	const requests = captureRequests(
		() =>
			new Response(`data: ${JSON.stringify(event)}\n\ndata: [DONE]\n\n`, {
				headers: { "Content-Type": "text/event-stream" },
			}),
	);
	const pick = () =>
		createWorkspaceModel(
			workersEnv,
			attribution,
			admission((input) =>
				allowed({
					tenantPaid: true,
					providerKeyId: "key/gateway",
					providerApiKey: "fixture-gateway-key",
					providerExecution: input.execution,
				}),
			).port,
			"gateway/fixture/gemini-3.1-flash-lite",
			false,
			"https://models.example/v1",
		);
	const model = pick();
	const reply = await model.stream(context).result();
	expect(reply.stopReason).toBe("toolUse");
	const next: Context = {
		...context,
		messages: [
			...context.messages,
			reply,
			{
				role: "toolResult",
				toolCallId: "call-1",
				toolName: "lookup",
				content: [{ type: "text", text: "42" }],
				isError: false,
				timestamp: 2,
			},
		],
	};
	await model.stream(next).result();
	// A restarted turn has a new port, which no longer knows the signature.
	await pick().stream(next).result();
	const sent = await Promise.all(
		requests.slice(1).map(async (request) => {
			const { messages } = (await request.json()) as {
				messages: Array<{ tool_calls?: (typeof call)[] }>;
			};
			return messages.find(({ tool_calls }) => tool_calls)?.tool_calls?.[0]
				?.extra_content.google.thought_signature;
		}),
	);
	expect(sent).toEqual(["signed", "skip_thought_signature_validator"]);
});

test("a call that moved from an own key to Tedix credits reports the key before it is sent", async () => {
	const fallback = {
		kind: "key",
		name: "Cloudflare Workers AI",
		reason: "spend_limit_reached",
	} as const;
	const admitted = admission(() => allowed({ ownKeyFallback: fallback }));
	const seen: string[] = [];
	const model = createWorkspaceModel(
		{
			...workersEnv,
			AI: {
				run: async () => {
					seen.push("sent");
					return { choices: [{ message: { content: "42" } }] };
				},
			} as unknown as WorkspaceModelEnv["AI"],
			AI_GATEWAY_LLM_ID: "",
			TEDIX_LOCAL_WORKERS_AI_ROUTE: "direct",
			ENVIRONMENT: "development",
		},
		{ ...attribution, onOwnKeyFallback: ({ name }) => seen.push(name) },
		admitted.port,
	);
	await model.stream(context, { maxTokens: 99 }).result();
	expect(seen).toEqual(["Cloudflare Workers AI", "sent"]);
});

test.each([
	[undefined, "No model is configured for workspace chat"],
	["@cf/fixture/removed", "This model is not configured for workspace chat"],
	["gateway/fixture", "This model's gateway is not on for the organization"],
] as const)(
	"a missing model %s preserves its text and logs model_unavailable",
	(id, text) => {
		let error: unknown;
		try {
			createWorkspaceModel({}, attribution, admission().port, id);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(Error);
		expect((error as Error).message).toBe(text);
		expect(turnFailureReason(error)).toBe("model_unavailable");
		expect(turnFailure((error as Error).message)).toEqual(turnFailure(text));
	},
);
test.each(["monthly_credit_limit_reached", "entitlement_inactive"] as const)(
	"investigation selectors preserve the %s admission code without changing text",
	async (code) => {
		const requests = captureRequests(completion);
		const admitted = admission(() => ({
			allowed: false,
			code,
			entitlement: null,
		}));
		const model = createWorkspaceModel(workersEnv, attribution, admitted.port);
		const signal = new AbortController().signal;
		for (const [invoke, text] of [
			[
				() => chooseFileSearch(model, "Find the entry point", signal),
				"The investigation could not choose its file search because the model request failed.",
			],
			[
				() =>
					chooseInvestigationFile(
						model,
						"Find the entry point",
						["src/index.ts"],
						signal,
						[],
					),
				"The investigation could not choose its follow-up file because the model request failed.",
			],
		] as const) {
			let error: unknown;
			try {
				await invoke();
			} catch (caught) {
				error = caught;
			}
			expect(error).toBeInstanceOf(Error);
			expect((error as Error).message).toBe(text);
			expect(turnFailureReason(error)).toBe(
				code === "monthly_credit_limit_reached"
					? "credit_or_plan_limit"
					: "permission_refused",
			);
			expect(turnFailure((error as Error).message)).toEqual({
				error: text,
				errorKind: "other",
			});
		}
		expect(requests).toHaveLength(0);
		expect(admitted.authorized).toHaveLength(2);
	},
);

test.each(["http://10.0.0.1/v1", "https://10.0.0.1/v1"])(
	"a blocked gateway %s keeps its error text and logs model_unavailable",
	(url) => {
		let error: unknown;
		try {
			createWorkspaceModel(
				{},
				attribution,
				admission().port,
				"gateway/fixture/model",
				false,
				url,
			);
		} catch (caught) {
			error = caught;
		}
		expect(error).toBeInstanceOf(Error);
		expect(turnFailureReason(error)).toBe("model_unavailable");
		expect((error as Error).message).toContain(
			url.startsWith("http:")
				? "must use https"
				: "IP literal hosts are not allowed",
		);
	},
);
