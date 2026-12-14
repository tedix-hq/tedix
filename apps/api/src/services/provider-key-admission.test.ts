import {
	bedrockExecutionIdentity,
	gatewayExecutionIdentity,
	vendorKeyExecutionIdentity,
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
	policy: vi.fn(),
	spend: vi.fn(),
	secret: vi.fn(),
}));
vi.mock("@tedix/db/queries/runner-policy", () => ({
	getOrganizationProviders: mocks.providers,
	getOrganizationRunnerPolicy: async (db: unknown, org: string) => ({
		providers: await mocks.providers(db, org),
		...mocks.policy(),
	}),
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

const admit = (identity = tedixBedrock, pin?: string) =>
	admitProviderKey({
		db: {} as never,
		masterKey: "master",
		organizationId: "org-1",
		identity,
		now: Date.parse("2026-12-09T12:00:00Z"),
		pin,
	});

const anthropic = vendorKeyExecutionIdentity({
	provider: "anthropic",
	model: "claude-sonnet-4-5",
	gatewayAccountId: "gateway-account",
	gatewayId: "llm",
	transportKind: "https",
});

describe("admitProviderKey", () => {
	beforeEach(() => {
		mocks.policy.mockReturnValue({});
		mocks.secret.mockResolvedValue({
			encryptedValue: "TESTKEYID0000000001:secretsecretsecretsecret",
		});
		mocks.spend.mockResolvedValue({ costUsd: 0.004, calls: 2 });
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

	it("moves a fixed Workers AI call with no Tedix route to the key's account; Auto Router stays Tedix's", async () => {
		mocks.providers.mockResolvedValue({
			"key/workers-ai": {
				name: "Workers AI (your key)",
				kind: "api_key",
				enabled: true,
				billing: "Your own key",
				apiKey: {
					vendor: "workers-ai",
					accountId: "tenantaccount1",
					secretRef: "PROVIDER_WORKERS_AI_KEY",
				},
				chatProviders: ["workers-ai"],
				efforts: [],
				models: {},
			},
		} as RunnerProviders);
		// What a sender proposes with no `AI` binding and no Workers AI gateway.
		const proposed = {
			provider: "workers-ai" as const,
			requestModel: "@cf/openai/gpt-oss-120b",
			gatewayAccountId: "gateway-account",
			gatewayId: null,
			transportKind: "workers-ai-binding" as const,
			apiKind: "workers-ai-chat" as const,
			providerResource: null,
			providerOrigin: null,
			deployment: null,
		};
		expect(await admit(proposed)).toMatchObject({
			kind: "key",
			providerKeyId: "key/workers-ai",
			apiKey: "TESTKEYID0000000001:secretsecretsecretsecret",
			identity: {
				transportKind: "direct-https",
				providerResource: "tenantaccount1",
				providerOrigin: "https://api.cloudflare.com",
				gatewayAccountId: null,
				requestModel: "@cf/openai/gpt-oss-120b",
			},
		});
		expect(
			await admit({
				...proposed,
				requestModel: "cloudflare/auto",
				gatewayId: "llm",
				transportKind: "gateway-https",
			}),
		).toEqual({ kind: "none" });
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
			keyInstance: {
				id: "key/aws-bedrock",
				historical: true,
				region: "us-east-1",
				includeBedrockMeter: true,
			},
			since: "2026-12-01T00:00:00.000Z",
		});
		expect(mocks.secret).not.toHaveBeenCalled();
	});

	it("uses the key and limit of the instance that lists the requested model", async () => {
		const providers = withKey();
		const original = providers["key/aws-bedrock"];
		const id = "key/aws-bedrock-europe";
		mocks.providers.mockResolvedValue({
			...providers,
			[id]: {
				...original,
				apiKey: {
					...original.apiKey,
					region: "eu-west-1",
					secretRef: "EUROPE_KEY",
				},
				models: { [tedixBedrock.requestModel]: {} },
				monthlySpendLimitUsd: 1,
			},
		});
		expect(await admit()).toMatchObject({
			kind: "key",
			providerKeyId: id,
			identity: {
				providerOrigin: "https://bedrock-runtime.eu-west-1.amazonaws.com",
			},
		});
		expect(mocks.secret).toHaveBeenCalledWith(
			expect.anything(),
			"org-1",
			"EUROPE_KEY",
		);
		expect(mocks.spend).toHaveBeenCalledWith(
			expect.anything(),
			expect.objectContaining({
				keyInstance: expect.objectContaining({ id, region: "eu-west-1" }),
			}),
		);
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

	describe("two keys for one model", () => {
		const europe = "key/aws-bedrock-europe";
		const twoKeys = () => {
			const providers = withKey({
				models: { [tedixBedrock.requestModel]: {} },
				monthlySpendLimitUsd: 5,
			});
			const original = providers["key/aws-bedrock"];
			return {
				...providers,
				[europe]: {
					...original,
					apiKey: { ...original.apiKey, region: "eu-west-1" },
					monthlySpendLimitUsd: 1,
				},
			} as RunnerProviders;
		};
		const capped = (...ids: string[]) =>
			mocks.spend.mockImplementation(
				async (_db, query: { keyInstance?: { id: string } }) => ({
					costUsd: ids.includes(query.keyInstance?.id ?? "") ? 10 : 0,
					calls: 1,
				}),
			);

		beforeEach(() => {
			mocks.providers.mockResolvedValue(twoKeys());
			mocks.policy.mockReturnValue({
				sourceOrder: [europe, "key/aws-bedrock"],
			});
		});

		it("takes the first key in Providers source order and moves to the next at its limit", async () => {
			capped();
			expect(await admit()).toMatchObject({
				kind: "key",
				providerKeyId: europe,
			});
			capped(europe);
			const result = await admit();
			expect(result).toMatchObject({
				kind: "key",
				providerKeyId: "key/aws-bedrock",
				identity: { providerResource: "222222222222" },
			});
			expect(result.transitions).toEqual([
				{
					fromProvider: europe,
					toProvider: "key/aws-bedrock",
					fromPayer: "tenant",
					toPayer: "tenant",
					reason: "provider_spend_limit_reached",
				},
			]);
		});

		it("stops with own providers only when every key is capped", async () => {
			capped(europe, "key/aws-bedrock");
			const result = await admit();
			expect(result).toMatchObject({
				kind: "denied",
				response: { code: "provider_spend_limit_reached" },
			});
			expect(result.transitions?.map((step) => step.toPayer)).toEqual([
				"tenant",
			]);
		});

		it("runs on Tedix's account only when the organization allowed Tedix included", async () => {
			capped(europe, "key/aws-bedrock");
			mocks.policy.mockReturnValue({
				sourceOrder: [europe, "key/aws-bedrock"],
				providerFallback: "tedix_included",
			});
			const result = await admit();
			expect(result.kind).toBe("none");
			expect(result.transitions?.at(-1)).toEqual({
				fromProvider: "key/aws-bedrock",
				toProvider: "tedix/aws-bedrock",
				fromPayer: "tenant",
				toPayer: "tedix",
				reason: "provider_spend_limit_reached",
			});
			mocks.policy.mockReturnValue({
				providerFallback: "tedix_included",
				tedixCredits: "off",
			});
			expect((await admit()).kind).toBe("denied");
		});

		it("keeps a pinned call on its key, even at its limit with Tedix included", async () => {
			capped(europe);
			mocks.policy.mockReturnValue({
				sourceOrder: [europe, "key/aws-bedrock"],
				providerFallback: "tedix_included",
			});
			const result = await admit(tedixBedrock, europe);
			expect(result).toMatchObject({
				kind: "denied",
				response: { code: "provider_spend_limit_reached" },
			});
			expect(result.transitions).toBeUndefined();
			expect(await admit(tedixBedrock, "key/aws-bedrock")).toMatchObject({
				kind: "key",
				providerKeyId: "key/aws-bedrock",
			});
			expect(await admit(tedixBedrock, "key/openai")).toMatchObject({
				kind: "denied",
				response: { code: "provider_key_unavailable" },
			});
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

	it("pays a Gemini call with the organization's Google key, and refuses one without it", async () => {
		const gemini = vendorKeyExecutionIdentity({
			provider: "google-ai-studio",
			model: "gemini-3.8-flash",
			gatewayAccountId: "gateway-account",
			gatewayId: "llm",
			transportKind: "https",
		});
		mocks.providers.mockResolvedValue(
			platformRunnerPolicy.providers as RunnerProviders,
		);
		expect(await admit(gemini)).toMatchObject({
			kind: "denied",
			response: {
				code: "provider_key_unavailable",
				message: expect.stringContaining("own Google key"),
			},
		});
		mocks.secret.mockResolvedValue({
			encryptedValue: "fixture-google-org-key",
		});
		mocks.providers.mockResolvedValue({
			...platformRunnerPolicy.providers,
			"key/google": {
				name: "Google Gemini (your key)",
				kind: "api_key",
				enabled: true,
				billing: "Your own key",
				apiKey: { vendor: "google", secretRef: "PROVIDER_GOOGLE_KEY" },
				chatProviders: ["google"],
				efforts: [],
				models: {},
			},
		} as RunnerProviders);
		expect(await admit(gemini)).toMatchObject({
			kind: "key",
			providerKeyId: "key/google",
			apiKey: "fixture-google-org-key",
			identity: { provider: "google-ai-studio" },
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
