import { bedrockExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import {
	platformRunnerPolicy,
	type RunnerProviders,
} from "@tedix/api-contract/schemas/runner-policy";
import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { admitProviderKey } from "./provider-key-admission";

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

const admit = () =>
	admitProviderKey({
		db: {} as never,
		masterKey: "master",
		organizationId: "org-1",
		identity: tedixBedrock,
		now: Date.parse("2026-12-09T12:00:00Z"),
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
});
