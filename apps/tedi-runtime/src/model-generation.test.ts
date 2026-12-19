/** Run through test:provider in workerd. */
import assert from "node:assert/strict";
import { modelCatalogEntry } from "@tedix/api-contract/test/model-catalog";
import { dynamicTool, generateText, jsonSchema, streamText } from "ai";
import { responsesFixtureStream } from "../test/pi-runtime/responses-recovery-fixture";
import { azureModel } from "./ai-sdk-adapter";
import type { PlatformClient } from "./brain/platform-client";
import { resolveFacetGeneration } from "./facet-generation-settings";
import { describeFacetTools } from "./facet-tool-descriptors";
import type { AzureChatEnv } from "./llm";
import {
	modelRequestTelemetry,
	type ModelRequestTelemetry,
} from "./model-request-telemetry";
import { privateInferenceOriginGuard } from "./runtime-inference-origin";
import { createWorkApprovalAiTools } from "./work-approval-tools";

const modelId = "gpt-5.6-terra";
const orgId = "00000000-0000-4000-8000-000000000001";
const observed: { url: string; body: Record<string, any>; headers: Headers }[] =
	[];
const authorizations: Record<string, any>[] = [];
const receipt = {
	settlementMode: "disabled",
	attributionVersion: 3,
	sendBefore: "2099-01-01T00:00:00.000Z",
	reservationId: null,
	expiresAt: null,
	estimatedCredits: null,
};
const env = {
	AZURE_OPENAI_RESOURCE: "test-resource",
	AZURE_CHAT_DEPLOYMENT: modelId,
	AZURE_OPENAI_API_VERSION: "2025-03-01-preview",
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "test-gateway",
	AI_GATEWAY_BINDING_PROVIDERS: "azure-openai",
	SECRETS_MASTER_KEY: "fixture-signing-secret",
	TEDIX_BILLING_SETTLEMENT_MODE: "disabled",
	AI: {
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			const request = new Request(input, init);
			const body = (await request.json()) as Record<string, any>;
			observed.push({ url: request.url, body, headers: request.headers });
			if (body.stream) return responsesFixtureStream(2);
			return completedResponse([
				{
					type: "message",
					id: "msg-test",
					role: "assistant",
					content: [{ type: "output_text", text: "ok", annotations: [] }],
				},
			]);
		},
	},
	API_SERVICE: {
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			authorizations.push(
				(await new Request(input, init).json()) as Record<string, any>,
			);
			return Response.json({
				json: {
					...receipt,
					allowed: true,
					executionId: crypto.randomUUID(),
				},
			});
		},
	},
};
const model = fixtureModel();
const prompt = "hello";
const catalog = [modelCatalogEntry(`azure-openai/${modelId}`)];

// Cover a no-reasoning request and an extended effort through the real SDK.
for (const effort of ["none", "xhigh"] as const) {
	const settings = resolveFacetGeneration(
		{ provider: "azure-openai", model: modelId },
		{ reasoningEffort: effort, maxOutputTokens: 32_000 },
		{},
		catalog,
	);
	await streamText({
		model,
		prompt,
		...settings.turnConfig,
		maxRetries: 0,
	}).text;
	const { body } = observed.at(-1)!;
	assert.equal(body.reasoning.effort, effort);
	assert.equal(body.max_output_tokens, 32_000);
}
const { url, headers } = observed[0]!;
assert.equal(
	url,
	"https://workers-binding.ai/ai-gateway/gateways/test-gateway/azure-openai/test-resource/openai/v1/responses",
);
assert.equal(headers.has("api-key"), false);
assert.ok(headers.has("cf-aig-authorization"));
const admission = authorizations[0]!.json;
assert.equal(admission.execution.provider, "azure-openai");
assert.equal(admission.execution.requestModel, modelId);
assert.equal(admission.organizationId, orgId);
assert.equal(admission.estimatedOutputTokens, 32_000);
assert.equal(JSON.parse(headers.get("cf-aig-metadata")!).orgId, orgId);

const cacheTelemetry: ModelRequestTelemetry[] = [];
await generateText({
	model: fixtureModel({}, (request) => cacheTelemetry.push(request)),
	system: [
		{
			role: "system",
			content: "stable persona",
			providerOptions: {
				azure: { promptCacheBreakpoint: { mode: "explicit" } },
			},
		},
		{ role: "system", content: "dynamic tools" },
	],
	prompt,
	maxRetries: 0,
	providerOptions: {
		azure: {
			promptCacheKey: "tedix-pc-v1-opaque",
			promptCacheOptions: { mode: "explicit", ttl: "30m" },
		},
	},
});
assert.equal(cacheTelemetry[0]?.promptCacheKeyPresent, true);
assert.equal(cacheTelemetry[0]?.promptCacheMode, "explicit");
assert.equal(cacheTelemetry[0]?.promptCacheBreakpointCount, 1);
const cachedBody = observed.at(-1)!.body;
assert.equal(cachedBody.prompt_cache_key, "tedix-pc-v1-opaque");
assert.equal(cachedBody.prompt_cache_options.ttl, "30m");

const count = observed.length;
await assert.rejects(
	generateText({
		model: fixtureModel({ API_SERVICE: undefined }),
		prompt,
		maxRetries: 0,
	}),
	/billing binding/,
);
assert.equal(observed.length, count, "no provider request before admission");
const admittedCount = authorizations.length;
await assert.rejects(
	generateText({
		model: fixtureModel({}, () => {
			throw new Error("fixture rejected inspected request");
		}),
		prompt,
		maxRetries: 0,
	}),
	/fixture rejected inspected request/,
);
assert.equal(
	authorizations.length,
	admittedCount,
	"inspection failure never reaches billing",
);
assert.equal(
	observed.length,
	count,
	"inspection failure never reaches the provider",
);

for (const body of [
	{
		tools: [
			{
				type: "function",
				name: "spoof",
				parameters: {
					type: "object",
					properties: { prompt_cache_breakpoint: { type: "string" } },
				},
			},
		],
	},
	{
		input: [
			{
				role: "developer",
				content: [
					{
						type: "input_text",
						text: "stable but incorrectly marked",
						prompt_cache_breakpoint: { mode: "implicit" },
					},
				],
			},
		],
	},
]) {
	const telemetry = modelRequestTelemetry(
		"https://example.com/openai/v1/responses",
		JSON.stringify(body),
	);
	assert.equal(telemetry?.promptCacheBreakpointCount, 0);
}

assert.equal(
	modelRequestTelemetry("https://example.com/chat/completions", "bad json"),
	null,
);
const secret = "private-input-that-must-never-enter-telemetry";
assert.ok(
	!JSON.stringify(
		modelRequestTelemetry(
			"https://example.com/chat/completions",
			JSON.stringify({
				messages: secret,
				reasoning_effort: secret,
				max_completion_tokens: 32_000,
			}),
		),
	).includes(secret),
);

const beforeInvalid = {
	sends: observed.length,
	admissions: authorizations.length,
};
await assert.rejects(
	generateText({
		model,
		prompt,
		maxRetries: 0,
		providerOptions: { azure: { store: true } },
	}),
	/stateless Responses/,
);
assert.deepEqual(
	{ sends: observed.length, admissions: authorizations.length },
	beforeInvalid,
);
for (const kind of ["caller", "deadline"] as const) {
	let sends = 0;
	const caller = new AbortController();
	const transport = {
		fetch: async (input: RequestInfo | URL, init?: RequestInit) => {
			sends++;
			const signal = new Request(input, init).signal;
			if (kind === "caller")
				setTimeout(() => caller.abort(new Error("fixture caller canceled")), 1);
			return new Promise<Response>((_resolve, reject) => {
				if (signal.aborted) reject(signal.reason);
				else
					signal.addEventListener("abort", () => reject(signal.reason), {
						once: true,
					});
			});
		},
	};
	await assert.rejects(
		generateText({
			model: fixtureModel({
				AI: transport,
				TEDI_AI_REQUEST_TIMEOUT_MS: "5000",
			}),
			prompt,
			abortSignal: caller.signal,
			maxRetries: 0,
		}),
		kind === "caller" ? /fixture caller canceled/ : /timeout|timed out/i,
	);
	assert.equal(sends, 1);
}
let failedSends = 0;
await assert.rejects(
	generateText({
		model: fixtureModel({
			AI: {
				fetch: async () => {
					failedSends++;
					return providerUnavailable();
				},
			},
		}),
		prompt,
		maxRetries: 0,
	}),
	/fixture provider unavailable/,
);
assert.equal(failedSends, 1, "no second transport after provider failure");
const beforeDenied = observed.length;
await assert.rejects(
	generateText({
		model: fixtureModel({
			API_SERVICE: {
				fetch: async () =>
					Response.json({
						json: {
							...receipt,
							allowed: false,
							code: "monthly_credit_limit_reached",
							entitlement: null,
							executionId: crypto.randomUUID(),
						},
					}),
			},
		}),
		prompt,
		maxRetries: 0,
	}),
	/blocked by billing policy/,
);
assert.equal(
	observed.length,
	beforeDenied,
	"denied admission never sends a provider request",
);

// A streamed facet tool must preserve the saved descriptor's optional fields.
const inboxCalls: unknown[] = [];
const inbox = createWorkApprovalAiTools(
	async () =>
		({
			listWorkApprovalInbox: async (input: unknown) => {
				inboxCalls.push(input);
				return { items: [] };
			},
		}) as unknown as PlatformClient,
).list_work_approval_inbox!;
const [inboxDescriptor] = describeFacetTools({
	list_work_approval_inbox: inbox,
});
assert.ok(inboxDescriptor);
const originalInboxSchema = structuredClone(inboxDescriptor.inputSchema);
await streamText({
	model,
	prompt,
	tools: {
		list_work_approval_inbox: dynamicTool({
			description: inboxDescriptor.description,
			inputSchema: jsonSchema(inboxDescriptor.inputSchema),
		}),
	},
	maxRetries: 0,
}).text;
const sent = observed.at(-1)!.body.tools[0];
assert.equal(sent.strict, false);
assert.deepEqual(sent.parameters.properties, originalInboxSchema.properties);
assert.deepEqual(
	sent.parameters.required ?? [],
	originalInboxSchema.required ?? [],
);
assert.deepEqual(inboxDescriptor.inputSchema, originalInboxSchema);

// A native tool validates provider arguments before calling the platform.
const cursor = {
	at: "2026-09-20T00:00:00.000Z",
	id: "00000000-0000-4000-8000-000000000003",
};
for (const args of [{ cursor }, { cursor: "__OMIT__" }]) {
	await generateText({
		model: fixtureModel({
			AI: {
				fetch: async () =>
					completedResponse([
						{
							type: "function_call",
							id: "fc-inbox",
							call_id: "call-inbox",
							name: "list_work_approval_inbox",
							arguments: JSON.stringify(args),
							status: "completed",
						},
					]),
			},
		}),
		prompt,
		tools: { list_work_approval_inbox: inbox },
		maxRetries: 0,
	});
}
assert.deepEqual(inboxCalls, [{ cursor }]);

// Each actual SDK retry is a new dispatch with its own immutable receipt.
const retryMetadata: Record<string, unknown>[] = [];
const retryAdmissionStart = authorizations.length;
const retried = await generateText({
	model: fixtureModel({
		AI: {
			fetch: async (input, init) => {
				const request = new Request(input, init);
				retryMetadata.push(JSON.parse(request.headers.get("cf-aig-metadata")!));
				if (retryMetadata.length === 1) return providerUnavailable();
				return env.AI.fetch(request);
			},
		},
	}),
	prompt,
	maxRetries: 1,
});
assert.equal(retried.text, "ok");
assert.equal(retryMetadata.length, 2);
const retryEnvelopes = retryMetadata.map((metadata) =>
	JSON.parse(metadata.attribution as string),
);
assert.ok(
	retryEnvelopes.every((entry) => entry.v === 3 && typeof entry.e === "string"),
);
assert.notEqual(retryEnvelopes[0].e, retryEnvelopes[1].e);
const retryAdmissions = authorizations.slice(retryAdmissionStart);
assert.equal(retryAdmissions.length, 2);
assert.notEqual(
	retryAdmissions[0]!.json.idempotencyKey,
	retryAdmissions[1]!.json.idempotencyKey,
);
assert.deepEqual(
	retryAdmissions[0]!.json.execution,
	retryAdmissions[1]!.json.execution,
);

function fixtureModel(
	overrides: Partial<typeof env> &
		Pick<AzureChatEnv, "TEDI_AI_REQUEST_TIMEOUT_MS"> = {},
	inspect?: (request: ModelRequestTelemetry) => void,
) {
	const tediId = "fixture-tedi";
	const owner = { orgId, tediId, objectId: "a".repeat(64) };
	const origin = privateInferenceOriginGuard(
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
		() => {},
	);
	return azureModel(
		{ ...env, ...overrides } as unknown as AzureChatEnv,
		{ orgId, tediId, source: "ci" },
		inspect,
		origin,
	).responses(modelId);
}

function completedResponse(output: object[]) {
	return Response.json({
		id: "resp-test",
		object: "response",
		created_at: 1,
		model: modelId,
		status: "completed",
		output,
		usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
	});
}

function providerUnavailable() {
	return Response.json(
		{
			error: { message: "fixture provider unavailable", type: "server_error" },
		},
		{ status: 503 },
	);
}
