import { bedrockExecutionIdentity } from "@tedix/api-contract/schemas/provider-execution";
import { describe, expect, it } from "vite-plus/test";
import { signBedrockOwnKey } from "./bedrock";

describe("signBedrockOwnKey", () => {
	it("signs for the key's AWS origin and sends to the gateway in the key's region", async () => {
		const execution = bedrockExecutionIdentity({
			account: "222222222222",
			region: "eu-central-1",
			model: "us.anthropic.claude-sonnet-4-6",
			gatewayAccountId: "acct",
			gatewayId: "llm",
			transportKind: "https",
		});
		const signed = await signBedrockOwnKey({
			providerRoot: "https://gateway.ai.cloudflare.com/v1/acct/llm/aws-bedrock",
			suffix: "/model/us.anthropic.claude-sonnet-4-6/converse",
			messages: false,
			body: "{}",
			contentType: "application/json",
			key: {
				accessKeyId: "TESTKEYID0000000001",
				secretAccessKey: "secretsecretsecretsecret",
				execution,
			},
		});
		expect(signed.url).toBe(
			"https://gateway.ai.cloudflare.com/v1/acct/llm/aws-bedrock/bedrock-runtime/eu-central-1/model/us.anthropic.claude-sonnet-4-6/converse",
		);
		const authorization = signed.headers.get("authorization") ?? "";
		expect(authorization).toMatch(
			/^AWS4-HMAC-SHA256 Credential=TESTKEYID0000000001\/\d{8}\/eu-central-1\/bedrock\/aws4_request, SignedHeaders=host;x-amz-date, Signature=[0-9a-f]{64}$/,
		);
	});

	it("refuses a key whose execution is a different Bedrock API", async () => {
		const execution = bedrockExecutionIdentity({
			account: "222222222222",
			region: "us-east-1",
			model: "us.anthropic.claude-sonnet-4-6",
			gatewayAccountId: "acct",
			gatewayId: "llm",
			transportKind: "https",
		});
		await expect(
			signBedrockOwnKey({
				providerRoot: "https://gateway/aws-bedrock",
				suffix: "/messages",
				messages: true,
				body: "{}",
				contentType: "application/json",
				key: { accessKeyId: "A", secretAccessKey: "B", execution },
			}),
		).rejects.toThrow("does not match");
	});
});
