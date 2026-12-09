import { describe, expect, it } from "vite-plus/test";
import {
	AuthorizeRuntimeInferenceInputSchema,
	AuthorizeRuntimeInferenceResponseSchema,
} from "./runtime-entitlements";
const request = {
	organizationId: "org",
	settlementMode: "external",
	source: "kernel",
	workItemId: null,
	execution: {
		provider: "workers-ai",
		requestModel: "@cf/model",
		gatewayAccountId: "account",
		gatewayId: "gateway",
		transportKind: "workers-ai-binding",
		apiKind: "workers-ai-chat",
		providerResource: null,
		providerOrigin: null,
		deployment: null,
	},
	estimatedInputTokens: 1,
	estimatedOutputTokens: 1,
	idempotencyKey: "attempt-key",
};
describe("remote native inference contract", () => {
	it("requires a bounded origin assertion even for source=kernel and missing tedi", () => {
		expect(
			AuthorizeRuntimeInferenceInputSchema.safeParse(request).success,
		).toBe(false);
		expect(
			AuthorizeRuntimeInferenceInputSchema.safeParse({
				...request,
				originToken: "",
			}).success,
		).toBe(false);
		expect(
			AuthorizeRuntimeInferenceInputSchema.safeParse({
				...request,
				originToken: "a".repeat(16385),
			}).success,
		).toBe(false);
	});
	it("accepts the known signed projection", () => {
		expect(
			AuthorizeRuntimeInferenceInputSchema.safeParse({
				...request,
				originToken: "assertion",
			}).success,
		).toBe(true);
	});
	it("rejects caller-selected authority fields", () => {
		expect(
			AuthorizeRuntimeInferenceInputSchema.safeParse({
				...request,
				originToken: "assertion",
				plane: "organization_kernel",
			}).success,
		).toBe(false);
	});
});

it("requires modern Auto routing on new signed admission and keeps fixed requests", () => {
	const auto = {
		...request,
		originToken: "assertion",
		execution: {
			...request.execution,
			requestModel: "cloudflare/auto",
			transportKind: "gateway-https",
		},
	};
	expect(AuthorizeRuntimeInferenceInputSchema.safeParse(auto).success).toBe(
		false,
	);
	expect(
		AuthorizeRuntimeInferenceInputSchema.safeParse({
			...auto,
			execution: {
				...auto.execution,
				autoRouting: {
					version: 1,
					modality: "text",
					mode: "unrestricted",
					allowedProviders: null,
					allowedModels: null,
				},
			},
		}).success,
	).toBe(true);
});

it("never admits a regional key without its regional execution identity", () => {
	const admitted = {
		allowed: true,
		settlementMode: "external",
		attributionVersion: 3,
		executionId: "11111111-1111-4111-8111-111111111111",
		sendBefore: "2099-01-01T00:00:00.000Z",
		reservationId: null,
		expiresAt: null,
		estimatedCredits: null,
	};
	expect(
		AuthorizeRuntimeInferenceResponseSchema.safeParse(admitted).success,
	).toBe(true);
	expect(
		AuthorizeRuntimeInferenceResponseSchema.safeParse({
			...admitted,
			providerApiKey: "fictional-regional-key",
		}).success,
	).toBe(false);
	expect(
		AuthorizeRuntimeInferenceResponseSchema.safeParse({
			...admitted,
			providerExecution: request.execution,
		}).success,
	).toBe(false);
	expect(
		AuthorizeRuntimeInferenceResponseSchema.safeParse({
			...admitted,
			providerExecution: request.execution,
			providerApiKey: "fictional-regional-key",
		}).success,
	).toBe(false);
});

it("admits an own Bedrock key only with its Bedrock execution and provider", () => {
	const bedrock = {
		provider: "aws-bedrock",
		requestModel: "us.anthropic.claude-sonnet-4-6",
		gatewayAccountId: "account",
		gatewayId: "gateway",
		transportKind: "gateway-https",
		apiKind: "bedrock-converse",
		providerResource: "222222222222",
		providerOrigin: "https://bedrock-runtime.us-east-1.amazonaws.com",
		deployment: "us.anthropic.claude-sonnet-4-6",
	};
	const admitted = {
		allowed: true,
		settlementMode: "external",
		attributionVersion: 3,
		executionId: "11111111-1111-4111-8111-111111111111",
		sendBefore: "2099-01-01T00:00:00.000Z",
		reservationId: null,
		expiresAt: null,
		estimatedCredits: null,
		tenantPaid: true,
		providerKeyId: "key/aws-bedrock",
		providerExecution: bedrock,
		providerAwsCredentials: {
			accessKeyId: "TESTKEYID0000000001",
			secretAccessKey: "secretsecretsecretsecret",
		},
	};
	const parse = (value: object) =>
		AuthorizeRuntimeInferenceResponseSchema.safeParse(value).success;
	expect(parse(admitted)).toBe(true);
	expect(parse({ ...admitted, providerKeyId: undefined })).toBe(false);
	expect(parse({ ...admitted, providerExecution: request.execution })).toBe(
		false,
	);
	expect(parse({ ...admitted, providerApiKey: "fictional-key" })).toBe(false);
});
