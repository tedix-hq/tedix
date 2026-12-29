import "@tedix/db/test/register-mocked-d1-client";
import { afterEach, beforeEach, expect, it, vi } from "vite-plus/test";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
} from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { decodeAiGatewayAttribution } from "@tedix/api-contract/schemas/ai-gateway-attribution";
import type { NewProviderExecutionAttemptRow } from "@tedix/db/schema/provider-executions";
import { createRouterClient } from "@orpc/server";
import type { BaseContext } from "../rpc/orpc";
import { ask } from "../rpc/routers/memory-graph/ask";
import { probeAeoQuery } from "./aeo-probe";
import { proposeCmsEditorDraft } from "./cms-editor-proposals";
import type { KernelEnv } from "../rpc/routers/kernel/llm";

const mocks = vi.hoisted(() => ({
	policy: vi.fn(),
	budget: vi.fn(),
	insert: vi.fn(),
	find: vi.fn(),
	spend: vi.fn(),
	usage: vi.fn(),
	residencyPolicy: vi.fn(),
	recall: vi.fn(),
}));
// These cases fake each read; the combined read has its own database test.
vi.mock("@tedix/db/queries/billing/inference-reads", () => ({
	startInferenceReads: () => ({}),
}));
vi.mock("./decision-reader", () => ({
	resolveDecisionReader: async () => ({ userIds: [] }),
}));
vi.mock("./memory-hybrid-recall", () => ({ recallMemoryFacts: mocks.recall }));
vi.mock("@tedix/db/queries/rationale-records/list", () => ({
	findRationaleRecordsForQuestion: async () => [],
}));
vi.mock("../lib/traced-ai", async () => ({
	tracedAi: { generateObject: (await import("ai")).generateObject },
	objectSpanTelemetry: () => ({ functionId: "cms.editor_proposal" }),
}));
vi.mock("@tedix/db/queries/model-catalog", async () => {
	const { modelCatalogConfig, modelCatalogEntry } =
		await import("@tedix/api-contract/test/model-catalog");
	return {
		getPublishedModelCatalog: async () =>
			modelCatalogConfig([
				modelCatalogEntry("workers-ai/@cf/openai/gpt-oss-120b"),
			]),
	};
});
vi.mock("@tedix/db/queries/runner-policy", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/runner-policy")>()),
	getOrganizationRunnerPolicy: mocks.policy,
	getOrganizationProviders: async () =>
		effectiveProviders(await mocks.policy()),
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: async () => ({ encryptedValue: "sealed" }),
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: async () => "tenant-test-key",
}));
vi.mock("@tedix/db/queries/billing/provider-key-spend", async (original) => ({
	...(await original<object>()),
	sumProviderKeySpend: mocks.spend,
}));
vi.mock("@tedix/db/queries/data-residency", () => ({
	getOrganizationResidencyPolicy: mocks.residencyPolicy,
	listResidencyProviders: async () => [],
}));
vi.mock("./runtime-budget-admission", () => ({
	authorizeRuntimeBudget: mocks.budget,
}));
vi.mock("@tedix/db/queries/provider-executions", async (original) => ({
	...(await original<typeof import("@tedix/db/queries/provider-executions")>()),
	findProviderExecutionAdmission: mocks.find,
	buildProviderExecutionInsertStatement: mocks.insert,
	getProviderExecutionsByIds: async () => [await mocks.find()],
}));
vi.mock("@tedix/db/queries/tedi-usage", () => ({
	insertCallCosts: mocks.usage,
}));
vi.mock("./models-dev-catalog", () => ({
	estimateModelsDevCost: async () => ({ costUsd: 0.01, rateVersionId: null }),
}));
const input = {
	siteId: "11111111-1111-4111-8111-111111111111",
	action: "rewrite" as const,
	draft: {
		collection: "posts",
		entryId: "entry",
		locale: "en",
		baseRevision: "rev",
		invocationId: "invocation-123456",
		fields: {
			title: "Old title",
			content: [
				{
					_type: "block",
					_key: "block1",
					children: [
						{
							_type: "span",
							_key: "span1",
							marks: ["link1"],
							text: "Old body",
						},
					],
					markDefs: [
						{ _key: "link1", _type: "link", href: "https://example.com" },
					],
				},
			],
		},
	},
};

const gatewayModel = "openai/gpt-4o-mini";
const gatewayModelRef = `gateway/example/${gatewayModel}`;
const policy = (
	overrides: Partial<OrganizationRunnerPolicy> = {},
): OrganizationRunnerPolicy => ({
	...platformRunnerPolicy,
	providers: {
		"workers-ai": platformRunnerPolicy.providers!["workers-ai"]!,
		"gateway/example": {
			name: "Gateway",
			kind: "gateway",
			enabled: true,
			efforts: [],
			monthlySpendLimitUsd: 1,
			gateway: {
				type: "openai-compatible",
				baseUrl: "https://openrouter.ai/api/v1",
				keySecretRef: "GATEWAY_TEST_KEY",
			},
			models: { [gatewayModel]: {} },
		},
	},
	sourceOrder: ["gateway/example", "workers-ai"],
	...overrides,
});
const aeoInput = {
	organizationId: "owner-org",
	runId: "aeo-run",
	query: "Which tools should I compare?",
};
const workers = vi.fn();
const gateway = vi.fn();
const env = {
	DB: {},
	SECRETS_MASTER_KEY: "test-key",
	TEDIX_BILLING_SETTLEMENT_MODE: "managed",
	AI_GATEWAY_ACCOUNT_ID: "account",
	AI_GATEWAY_LLM_ID: "gateway",
	AI: { run: workers },
} as unknown as KernelEnv;

const tokenUsage = { prompt_tokens: 20, completion_tokens: 10 };
function gatewayResponse(output: unknown) {
	return Response.json({
		choices: [
			{
				message: { role: "assistant", content: JSON.stringify(output) },
				finish_reason: "stop",
			},
		],
		usage: tokenUsage,
	});
}

beforeEach(() => {
	vi.resetAllMocks();
	mocks.find.mockResolvedValue(null);
	mocks.spend.mockResolvedValue({ costUsd: 0 });
	mocks.residencyPolicy.mockResolvedValue(null);
	mocks.policy.mockResolvedValue(policy());
	mocks.insert.mockImplementation(
		async (_db, row: NewProviderExecutionAttemptRow) => {
			mocks.find.mockResolvedValue(row);
		},
	);
	// Admission writes the dispatch row, and holds credits only for managed calls.
	mocks.budget.mockImplementation(async (input) => {
		if (input.execution) await mocks.insert(input.db, input.execution);
		const held = input.tenantPaid ? undefined : input.execution;
		return {
			allowed: true,
			settlementMode: "managed",
			reservationId: held?.billingReservationId ?? null,
			expiresAt: held?.sendBefore ?? null,
			estimatedCredits: held ? 1 : null,
		};
	});
	workers.mockResolvedValue({
		response: JSON.stringify({
			responseText: "Compare Tedix with other options.",
			intent: "commercial",
		}),
		usage: tokenUsage,
	});
	gateway.mockImplementation(async () =>
		gatewayResponse({
			segments: [
				{ id: "0", text: "New title" },
				{ id: "1", text: "New body" },
			],
		}),
	);
	vi.stubGlobal("fetch", gateway);
});
afterEach(() => vi.unstubAllGlobals());

it("routes CMS to the first source and writes its tenant-paid usage", async () => {
	const result = await proposeCmsEditorDraft(env, "owner-org", input);
	expect(result.values).toMatchObject({ title: "New title" });
	expect(workers).not.toHaveBeenCalled();
	expect(gateway).toHaveBeenCalledTimes(1);
	const [url, init] = gateway.mock.calls[0]!;
	expect(url).toBe("https://openrouter.ai/api/v1/chat/completions");
	expect(new Headers(init.headers).get("authorization")).toBe(
		"Bearer tenant-test-key",
	);
	const request = JSON.parse(init.body);
	expect(request.response_format.type).toBe("json_schema");
	expect(request).not.toHaveProperty("tools");
	const execution = mocks.insert.mock.calls[0]![1];
	expect(execution).toMatchObject({
		providerKeyId: "gateway/example",
		settlementMode: "external",
		billingReservationId: null,
	});
	expect(mocks.usage).toHaveBeenCalledWith(expect.anything(), [
		expect.objectContaining({
			orgId: "owner-org",
			executionId: execution.id,
			billingReservationId: null,
			inputTokens: 20,
			outputTokens: 10,
		}),
	]);
});

it("rejects a CMS proposal without selected text before calling a model", async () => {
	await expect(
		proposeCmsEditorDraft(env, "owner-org", {
			...input,
			draft: { ...input.draft, fields: {} },
		}),
	).rejects.toMatchObject({ code: "BAD_REQUEST" });
	expect(gateway).not.toHaveBeenCalled();
	expect(workers).not.toHaveBeenCalled();
});

it.each([
	["a non-string segment value", { id: "1", text: 42 }],
	["an unexpected segment ID", { id: "2", text: "Body" }],
])(
	"rejects CMS model output with %s rather than falling back",
	async (_reason, segment) => {
		mocks.policy.mockResolvedValue(
			policy({ providerFallback: "tedix_included" }),
		);
		gateway.mockResolvedValueOnce(
			gatewayResponse({ segments: [{ id: "0", text: "Title" }, segment] }),
		);
		await expect(
			proposeCmsEditorDraft(env, "owner-org", input),
		).rejects.toMatchObject({ code: "BAD_GATEWAY" });
		expect(workers).not.toHaveBeenCalled();
	},
);

it("refuses a CMS proposal at the gateway spend limit when Tedix fallback is off", async () => {
	mocks.spend.mockResolvedValue({ costUsd: 1 });
	await expect(
		proposeCmsEditorDraft(env, "owner-org", input),
	).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
	expect(gateway).not.toHaveBeenCalled();
	expect(workers).not.toHaveBeenCalled();
	expect(mocks.usage).not.toHaveBeenCalled();
});

it("falls back to a Tedix model for AEO when the tenant gateway reaches its spend limit", async () => {
	mocks.policy.mockResolvedValue(
		policy({ providerFallback: "tedix_included" }),
	);
	mocks.spend.mockResolvedValue({ costUsd: 1 });
	await expect(probeAeoQuery(env, aeoInput)).resolves.toMatchObject({
		intent: "commercial",
		modelRef: "workers-ai/@cf/openai/gpt-oss-120b",
	});
	expect(gateway).not.toHaveBeenCalled();
	const execution = mocks.budget.mock.calls[0]![0].execution;
	expect(execution.settlementMode).toBe("managed");
	expect(execution.billingReservationId).toBeTruthy();
	const [, body, options] = workers.mock.calls[0]!;
	expect(body.response_format).toEqual({ type: "json_object" });
	expect(
		decodeAiGatewayAttribution(options.gateway.metadata.attribution),
	).toMatchObject({
		runId: aeoInput.runId,
		executionId: execution.id,
		billingReservationId: execution.billingReservationId,
	});
});

it("returns AEO unavailable without sending on a residency-denied model", async () => {
	mocks.residencyPolicy.mockResolvedValue({ mode: "eu" });
	await expect(
		probeAeoQuery(env, {
			...aeoInput,
			modelId: "@cf/openai/gpt-oss-120b",
		}),
	).resolves.toBeNull();
	expect(workers).not.toHaveBeenCalled();
	expect(gateway).not.toHaveBeenCalled();
	expect(mocks.budget).not.toHaveBeenCalled();
});

it("refuses a hidden AEO model even when explicitly requested", async () => {
	const settings = policy();
	settings.providers!["gateway/example"]!.models[gatewayModel] = {
		hidden: true,
	};
	mocks.policy.mockResolvedValue(settings);
	await expect(
		probeAeoQuery(env, { ...aeoInput, modelId: gatewayModelRef }),
	).resolves.toBeNull();
	expect(gateway).not.toHaveBeenCalled();
	expect(workers).not.toHaveBeenCalled();
	expect(mocks.budget).not.toHaveBeenCalled();
});

const brainContext = {
	authType: "user",
	db: {} as BaseContext["db"],
	env,
	headers: new Headers(),
	organizationId: "owner-org",
	url: new URL("https://api.tedix.test/rpc/memoryGraph/ask"),
	user: { sub: "brain-reader", permissions: ["tedis:read"], roles: [] },
} as unknown as BaseContext;
const brainFact = {
	id: "fact-staging",
	content: "Validate releases in staging.",
};

function askBrain() {
	mocks.policy.mockResolvedValue(
		policy({ backgroundModelRef: gatewayModelRef }),
	);
	mocks.recall.mockResolvedValue([{ fact: brainFact }]);
	return createRouterClient(ask, { context: brainContext })({
		question: "Where do we validate?",
	});
}

it("answers Brain questions with citations on the organization's own gateway", async () => {
	gateway.mockResolvedValueOnce(
		gatewayResponse({
			answer: "Validate in staging.",
			sourceIds: [brainFact.id],
		}),
	);
	await expect(askBrain()).resolves.toEqual({
		answer: "Validate in staging.",
		citations: [{ kind: "fact", id: brainFact.id, excerpt: brainFact.content }],
	});
	expect(workers).not.toHaveBeenCalled();
});

it("sends no memory excerpts when Providers denies the Brain answer", async () => {
	mocks.spend.mockResolvedValue({ costUsd: 1 });
	await expect(askBrain()).rejects.toMatchObject({
		code: "SERVICE_UNAVAILABLE",
	});
	expect(gateway).not.toHaveBeenCalled();
	expect(workers).not.toHaveBeenCalled();
});
