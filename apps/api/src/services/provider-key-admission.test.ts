import {
	azureExecutionIdentity,
	bedrockExecutionIdentity,
	gatewayExecutionIdentity,
	vendorKeyExecutionIdentity,
	workersAiKeyExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import {
	platformRunnerPolicy,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import {
	admitGatewayProvider,
	admitProviderKey,
} from "./provider-key-admission";

const mocks = vi.hoisted(() => ({
	providers: vi.fn(),
	spend: vi.fn(),
	secret: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: mocks.providers,
}));
vi.mock("@tedix/db/queries/billing/provider-key-spend", async (original) => ({
	...(await original<object>()),
	sumProviderKeySpend: mocks.spend,
}));
vi.mock("@tedix/db/queries/organization-secrets", () => ({
	getOrgSecret: mocks.secret,
}));
vi.mock("@tedix/db/utils/secrets-encryption", () => ({
	decryptSecret: async (_key: string, _org: string, value: string) => value,
}));

const tedixBedrock = bedrockExecutionIdentity({
	account: "111111111111",
	region: "us-west-2",
	model: "us.anthropic.claude-sonnet-4-6",
	gatewayAccountId: "gateway-account",
	gatewayId: "llm",
	transportKind: "https",
});

const withKey = (extra: Partial<RunnerProviders[string]> = {}) => ({
	...platformRunnerPolicy.providers,
	"key/aws-bedrock": {
		name: "Amazon Bedrock (your key)",
		kind: "api_key" as const,
		enabled: true,
		billing: "Your own key",
		apiKey: {
			vendor: "aws-bedrock" as const,
			region: "us-east-1",
			accountId: "222222222222",
			secretRef: "PROVIDER_AWS_BEDROCK_KEY",
		},
		chatProviders: ["aws-bedrock" as const],
		efforts: [],
		models: {},
		...extra,
	},
});

const admit = (identity = tedixBedrock) =>
	admitProviderKey({
		db: {} as never,
		masterKey: "master",
		organizationId: "org-1",
		identity,
		now: Date.parse("2026-12-09T12:00:00Z"),
	});

const anthropic = vendorKeyExecutionIdentity({
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	gatewayAccountId: "gateway-account",
	gatewayId: "llm",
	transportKind: "https",
});

const apiKeyProvider = (
	vendor: "anthropic" | "azure-openai",
	extra: Record<string, unknown> = {},
) => ({
	...platformRunnerPolicy.providers,
	[`key/${vendor}`]: {
		name: "Your key",
		kind: "api_key" as const,
		enabled: true,
		billing: "Your own key",
		apiKey: {
			vendor,
			secretRef: "PROVIDER_KEY",
			...(vendor === "azure-openai"
				? {
						endpoint: "https://Contoso-East.openai.azure.com",
						deployment: "gpt-4o",
					}
				: {}),
		},
		efforts: [],
		models: {},
		...extra,
	},
});

describe("admitProviderKey", () => {
	beforeEach(() => {
		mocks.secret.mockResolvedValue({
			encryptedValue: "TESTKEYID0000000001:secretsecretsecretsecret",
		});
		mocks.spend.mockResolvedValue({ costUsd: 0.004, calls: 2 });
	});

	it("leaves Bedrock on Tedix's account when no own key is on", async () => {
		mocks.providers.mockResolvedValue(
			withKey({ enabled: false }) as RunnerProviders,
		);
		expect(await admit()).toEqual({ kind: "none" });
	});

	it("moves the call to the key's own AWS account and region", async () => {
		mocks.providers.mockResolvedValue(withKey() as RunnerProviders);
		const result = await admit();
		expect(result).toMatchObject({
			kind: "key",
			providerKeyId: "key/aws-bedrock",
			awsCredentials: {
				accessKeyId: "TESTKEYID0000000001",
				secretAccessKey: "secretsecretsecretsecret",
			},
			identity: {
				providerResource: "222222222222",
				providerOrigin: "https://bedrock-runtime.us-east-1.amazonaws.com",
				requestModel: "us.anthropic.claude-sonnet-4-6",
				gatewayId: "llm",
			},
		});
	});

	it("refuses once this month's spend reaches the limit", async () => {
		mocks.providers.mockResolvedValue(
			withKey({ monthlySpendLimitUsd: 0.01 }) as RunnerProviders,
		);
		mocks.spend.mockResolvedValue({ costUsd: 0.0123, calls: 3 });
		const result = await admit();
		expect(result).toMatchObject({
			kind: "denied",
			response: { allowed: false, code: "provider_spend_limit_reached" },
		});
		expect(mocks.spend).toHaveBeenCalledWith(expect.anything(), {
			organizationId: "org-1",
			provider: "aws-bedrock",
			providerResource: "222222222222",
			since: "2026-12-01T00:00:00.000Z",
		});
		expect(mocks.secret).not.toHaveBeenCalled();
	});

	it("refuses an untested key instead of falling back to Tedix's account", async () => {
		const providers = withKey();
		delete (providers["key/aws-bedrock"].apiKey as { accountId?: string })
			.accountId;
		mocks.providers.mockResolvedValue(providers as RunnerProviders);
		expect(await admit()).toMatchObject({
			kind: "denied",
			response: { code: "provider_key_unavailable" },
		});
	});

	it("refuses an Anthropic call when the organization has no Anthropic key", async () => {
		mocks.providers.mockResolvedValue(
			platformRunnerPolicy.providers as RunnerProviders,
		);
		expect(await admit(anthropic)).toMatchObject({
			kind: "denied",
			response: { code: "provider_key_unavailable" },
		});
	});

	it("limits an Anthropic key by the spend of calls that record no resource", async () => {
		mocks.providers.mockResolvedValue(
			apiKeyProvider("anthropic", {
				monthlySpendLimitUsd: 1,
			}) as RunnerProviders,
		);
		mocks.secret.mockResolvedValue({ encryptedValue: "sk-ant-test-key-1" });
		expect(await admit(anthropic)).toMatchObject({
			kind: "key",
			apiKey: "sk-ant-test-key-1",
			identity: anthropic,
		});
		expect(mocks.spend).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				provider: "anthropic",
				providerResource: null,
			}),
		);
	});

	it("moves an Azure call to the key's resource on the same deployment", async () => {
		mocks.providers.mockResolvedValue(
			apiKeyProvider("azure-openai") as RunnerProviders,
		);
		mocks.secret.mockResolvedValue({ encryptedValue: "azure-key-0123456789" });
		const tedixAzure = azureExecutionIdentity({
			url: "https://gateway.ai.cloudflare.com/v1/gateway-account/llm/azure-openai/tedix-res/openai/v1/responses",
			model: "gpt-6-luna",
			accountId: "gateway-account",
			gatewayId: "llm",
			transportKind: "https",
		});
		expect(await admit(tedixAzure)).toMatchObject({
			kind: "key",
			apiKey: "azure-key-0123456789",
			identity: {
				provider: "azure-openai",
				providerResource: "contoso-east",
				providerOrigin: "https://contoso-east.openai.azure.com",
				deployment: "gpt-6-luna",
				apiKind: "azure-responses",
			},
		});
	});

	describe("Workers AI", () => {
		const tedixWorkersAi = {
			provider: "workers-ai" as const,
			requestModel: "@cf/openai/gpt-oss-120b",
			gatewayAccountId: "gateway-account",
			gatewayId: "llm",
			transportKind: "gateway-https" as const,
			apiKind: "workers-ai-chat" as const,
			providerResource: null,
			providerOrigin: null,
			deployment: null,
		};
		const workersAiKey = (extra: Record<string, unknown> = {}) => ({
			...platformRunnerPolicy.providers,
			"key/workers-ai": {
				name: "Workers AI (your key)",
				kind: "api_key" as const,
				enabled: true,
				billing: "Your own key",
				apiKey: {
					vendor: "workers-ai" as const,
					accountId: "orgacct123",
					secretRef: "PROVIDER_KEY",
				},
				efforts: [],
				models: {},
				...extra,
			},
		});

		it("moves the call to the key's Cloudflare account", async () => {
			mocks.providers.mockResolvedValue(workersAiKey() as RunnerProviders);
			mocks.secret.mockResolvedValue({ encryptedValue: "cf-token-0123456789" });
			expect(await admit(tedixWorkersAi)).toEqual({
				kind: "key",
				providerKeyId: "key/workers-ai",
				apiKey: "cf-token-0123456789",
				identity: workersAiKeyExecutionIdentity({
					account: "orgacct123",
					model: "@cf/openai/gpt-oss-120b",
				}),
			});
		});

		it("leaves Auto Router calls on Tedix's account", async () => {
			mocks.providers.mockResolvedValue(workersAiKey() as RunnerProviders);
			expect(
				await admit({ ...tedixWorkersAi, requestModel: "cloudflare/auto" }),
			).toEqual({ kind: "none" });
		});

		it("refuses once the key's monthly spend reaches its limit", async () => {
			mocks.providers.mockResolvedValue(
				workersAiKey({ monthlySpendLimitUsd: 0.001 }) as RunnerProviders,
			);
			const result = await admit(tedixWorkersAi);
			expect(result).toMatchObject({
				kind: "denied",
				response: { code: "provider_spend_limit_reached" },
			});
			expect(mocks.spend).toHaveBeenCalledWith(
				expect.anything(),
				expect.objectContaining({
					provider: "workers-ai",
					providerResource: "orgacct123",
				}),
			);
		});
	});
});

describe("admitGatewayProvider", () => {
	const gateway = (extra: Partial<RunnerProviders[string]> = {}) =>
		({
			"gateway/openrouter": {
				name: "OpenRouter",
				kind: "gateway",
				enabled: true,
				billing: "Your own gateway",
				gateway: {
					type: "openai-compatible",
					baseUrl: "https://openrouter.ai/api/v1",
					keySecretRef: "GATEWAY_OPENROUTER_KEY",
				},
				efforts: [],
				models: { "openai/gpt-4o-mini": {} },
				...extra,
			},
		}) as RunnerProviders;
	const call = (baseUrl = "https://openrouter.ai/api/v1") =>
		admitGatewayProvider({
			db: {} as never,
			masterKey: "master",
			organizationId: "org-1",
			identity: gatewayExecutionIdentity({
				ref: "gateway/openrouter/openai/gpt-4o-mini",
				baseUrl,
				model: "openai/gpt-4o-mini",
			}),
			now: Date.parse("2026-12-09T12:00:00Z"),
		});

	beforeEach(() => {
		vi.clearAllMocks();
		mocks.secret.mockResolvedValue({ encryptedValue: "sk-or-0123456789" });
		mocks.spend.mockResolvedValue({ costUsd: 0.5, calls: 3 });
	});

	it("hands out the gateway's key for a model it lists", async () => {
		mocks.providers.mockResolvedValue(gateway());
		expect(await call()).toMatchObject({
			kind: "key",
			providerKeyId: "gateway/openrouter",
			apiKey: "sk-or-0123456789",
			identity: {
				provider: "tenant",
				providerOrigin: "https://openrouter.ai",
				deployment: "openai/gpt-4o-mini",
			},
		});
	});

	it("never sends the key to another address, an off gateway or an unlisted model", async () => {
		mocks.providers.mockResolvedValue(gateway());
		expect(await call("https://attacker.example.com/v1")).toMatchObject({
			kind: "denied",
			response: { code: "model_route_unavailable" },
		});
		mocks.providers.mockResolvedValue(gateway({ enabled: false }));
		expect((await call()).kind).toBe("denied");
		mocks.providers.mockResolvedValue(gateway({ models: {} }));
		expect((await call()).kind).toBe("denied");
		expect(mocks.secret).not.toHaveBeenCalled();
	});

	it("refuses once the gateway's spend this month reaches its limit", async () => {
		mocks.providers.mockResolvedValue(gateway({ monthlySpendLimitUsd: 0.5 }));
		expect(await call()).toMatchObject({
			kind: "denied",
			response: { code: "provider_spend_limit_reached" },
		});
		expect(mocks.spend).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				provider: "tenant",
				gatewayProviderId: "gateway/openrouter",
			}),
		);
	});
});
