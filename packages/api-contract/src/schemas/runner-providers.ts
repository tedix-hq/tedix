import * as z from "zod";
import { ModelProviderIdSchema } from "./model-catalog";
import { LocalExecutorSchema as executorSchema } from "./local-executor";
import { modelRouteTargetBlockReason } from "./model-route";

const modelTokenLimitsSchema = z.strictObject({
	context: z.number().int().positive().optional(),
	input: z.number().int().positive().optional(),
	output: z.number().int().positive().optional(),
});

const modelTokenCostsSchema = z.strictObject({
	input: z.number().nonnegative().optional(),
	output: z.number().nonnegative().optional(),
	cache_read: z.number().nonnegative().optional(),
	cache_write: z.number().nonnegative().optional(),
});

const providerEffortSchema = z.enum(["low", "medium", "high", "xhigh", "max"]);

/** One model a provider offers. Models the policy does not list are still offered. */
export const runnerProviderModelSchema = z.strictObject({
	name: z.string().trim().min(1).max(120).optional(),
	limit: modelTokenLimitsSchema.optional(),
	/** Catalog prices in USD per million tokens, supplied by the organization. */
	cost: modelTokenCostsSchema.optional(),
	/** What this model is good at, in the line Clef reads. */
	goodAt: z.string().trim().min(1).max(160).optional(),
	hidden: z.boolean().optional(),
});

/**
 * How an organization reaches a provider:
 * - `tedix_included`: Tedix runs it on its own accounts.
 * - `api_key`: the organization's own key with a model vendor.
 * - `gateway`: the organization's own AI gateway.
 * - `subscription`: a person's plan signed in on a runner (Codex, Claude).
 * - `local`: models or credentials kept on the organization's own machines.
 * Subscription and local providers are reported by runners and hold no secrets.
 */
export const RunnerProviderKindSchema = z.enum([
	"tedix_included",
	"api_key",
	"gateway",
	"subscription",
	"local",
]);
export type RunnerProviderKind = z.infer<typeof RunnerProviderKindSchema>;

/** The name of an encrypted organization secret (Settings > Secrets); never a key. */
export const organizationSecretRefSchema = z
	.string()
	.trim()
	.min(1)
	.max(100)
	.regex(
		/^[A-Z][A-Z0-9_]*$/,
		"Name an organization secret (e.g. ANTHROPIC_API_KEY); keys are never stored in the policy",
	);

const httpsUrlSchema = z
	.url()
	.max(500)
	.refine((url) => url.startsWith("https://"), "Use an https address");

const AWS_REGION = /^[a-z]{2}(?:-[a-z]+)+-\d+$/;
const AWS_REGION_MESSAGE = "Use an AWS region in lowercase, such as us-east-1.";
const AZURE_ENDPOINT_MESSAGE =
	"Use your Azure OpenAI resource address, such as https://example.openai.azure.com.";

/** Why an AWS region cannot be used, or null when it can. */
export function awsRegionError(value: string): string | null {
	return AWS_REGION.test(value.trim()) ? null : AWS_REGION_MESSAGE;
}

/** Why an Azure OpenAI endpoint cannot be used, or null when it can. */
export function azureEndpointError(value: string): string | null {
	try {
		const text = value.trim();
		const url = new URL(text);
		return url.protocol === "https:" &&
			!url.port &&
			url.pathname === "/" &&
			!/[?#]/.test(text) &&
			/^[a-z0-9-]+\.openai\.azure\.com$/.test(url.hostname)
			? null
			: AZURE_ENDPOINT_MESSAGE;
	} catch {
		return AZURE_ENDPOINT_MESSAGE;
	}
}

export const ApiKeyVendorSchema = z.enum([
	"anthropic",
	"openai",
	"azure-openai",
	"aws-bedrock",
	"workers-ai",
	/** The Gemini API (Google AI Studio). */
	"google",
]);
export type ApiKeyVendor = z.infer<typeof ApiKeyVendorSchema>;

/**
 * An organization's own key with a model vendor. The key itself is an
 * encrypted organization secret; an AWS secret holds
 * `ACCESS_KEY_ID:SECRET_ACCESS_KEY`.
 */
export const RunnerProviderApiKeySchema = z
	.strictObject({
		vendor: ApiKeyVendorSchema,
		/** AWS region of a Bedrock key. */
		region: z.string().trim().regex(AWS_REGION, AWS_REGION_MESSAGE).optional(),
		/** Azure OpenAI resource address, e.g. https://example.openai.azure.com. */
		endpoint: httpsUrlSchema
			.refine((url) => !azureEndpointError(url), AZURE_ENDPOINT_MESSAGE)
			.optional(),
		/** Azure OpenAI deployment name. */
		deployment: z.string().trim().min(1).max(200).optional(),
		/** models.dev model id when an Azure deployment has a custom name. */
		baseModel: z.string().trim().min(1).max(200).optional(),
		/**
		 * Cloudflare account of a Workers AI token, or the AWS account a Bedrock
		 * key belongs to (found by the key test).
		 */
		accountId: z
			.string()
			.trim()
			.regex(/^[A-Za-z0-9]{1,64}$/)
			.optional(),
		secretRef: organizationSecretRefSchema,
	})
	.superRefine((key, ctx) => {
		const need = (
			field: "region" | "endpoint" | "deployment" | "accountId",
		) => {
			if (!key[field])
				ctx.addIssue({
					code: "custom",
					path: [field],
					message: `A ${key.vendor} key needs its ${field}`,
				});
		};
		if (key.vendor === "aws-bedrock") need("region");
		if (key.vendor === "azure-openai") {
			need("endpoint");
			need("deployment");
		}
		if (key.vendor === "workers-ai") need("accountId");
		if (
			key.vendor === "aws-bedrock" &&
			key.accountId &&
			!/^\d{12}$/.test(key.accountId)
		)
			ctx.addIssue({
				code: "custom",
				path: ["accountId"],
				message: "An AWS account id has 12 digits",
			});
	});

/**
 * Headers a gateway needs besides the key (OpenRouter `HTTP-Referer` and
 * `X-Title`, Portkey `x-portkey-config`): header name to the organization
 * secret that holds its value. Only names are stored here and shown.
 */
const GATEWAY_RESERVED_HEADERS = new Set([
	"authorization",
	"api-key",
	"x-api-key",
	"content-type",
	"content-length",
	"accept",
	"host",
	"cookie",
	"transfer-encoding",
	"connection",
]);
export const GATEWAY_HEADER_LIMIT = 10;
export const isReservedGatewayHeader = (name: string) =>
	GATEWAY_RESERVED_HEADERS.has(name.toLowerCase()) ||
	name.toLowerCase().startsWith("cf-aig-");
export const gatewayHeaderNameSchema = z
	.string()
	.regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/, "Use a plain header name")
	.refine(
		(name) => !isReservedGatewayHeader(name),
		"This header is set by Tedix or carries the key",
	);
export const gatewayHeaderSecretRefsSchema = z
	.record(gatewayHeaderNameSchema, organizationSecretRefSchema)
	.refine(
		(headers) => Object.keys(headers).length <= GATEWAY_HEADER_LIMIT,
		`At most ${GATEWAY_HEADER_LIMIT} headers`,
	)
	.refine(
		(headers) =>
			new Set(Object.keys(headers).map((name) => name.toLowerCase())).size ===
			Object.keys(headers).length,
		"A header name appears twice",
	);

/**
 * Keys stay in organization secrets, so the address may not carry one. Calls
 * refuse private, local and Tedix hosts, so saving refuses them too.
 */
export const gatewayBaseUrlSchema = httpsUrlSchema
	.refine((value) => {
		const url = URL.parse(value);
		return url && !url.username && !url.password && !url.search && !url.hash;
	}, "Use an HTTPS address without credentials, query parameters or a fragment")
	.superRefine((value, ctx) => {
		const blocked = modelRouteTargetBlockReason(value);
		if (blocked)
			ctx.addIssue({
				code: "custom",
				message: `${blocked.charAt(0).toUpperCase()}${blocked.slice(1)}`,
			});
	});

export const CLOUDFLARE_ACCOUNT_ID_PATTERN = /^[0-9a-f]{32}$/i;
export const CLOUDFLARE_GATEWAY_ID_PATTERN = /^[a-z0-9][a-z0-9-_]{0,63}$/;

/** Check the format on save and test without rejecting legacy stored keys. */
export function workersAiAccountIdError(
	key: z.infer<typeof RunnerProviderApiKeySchema> | undefined,
): string | null {
	if (
		key?.vendor === "workers-ai" &&
		key.accountId &&
		!CLOUDFLARE_ACCOUNT_ID_PATTERN.test(key.accountId)
	)
		return "Use the 32-character hexadecimal account ID from the Cloudflare dashboard.";
	return null;
}

export const RunnerProviderGatewaySchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("cloudflare-ai-gateway"),
		accountId: z.string().trim().regex(CLOUDFLARE_ACCOUNT_ID_PATTERN),
		gatewayId: z.string().trim().regex(CLOUDFLARE_GATEWAY_ID_PATTERN),
		tokenSecretRef: organizationSecretRefSchema,
		headerSecretRefs: gatewayHeaderSecretRefsSchema.optional(),
	}),
	z.strictObject({
		type: z.literal("openai-compatible"),
		baseUrl: gatewayBaseUrlSchema,
		keySecretRef: organizationSecretRefSchema,
		headerSecretRefs: gatewayHeaderSecretRefsSchema.optional(),
	}),
]);

export const OPENCODE_IMPORT_MAX_GATEWAYS = 10;
export const OPENCODE_IMPORT_MAX_MODELS_PER_GATEWAY = 100;
export const RUNNER_POLICY_MAX_PROVIDERS = 64;
export const RUNNER_POLICY_MAX_MODELS_PER_PROVIDER = 500;

export const openCodeGatewayImportSchema = z.strictObject({
	name: z.string().trim().min(1).max(80),
	baseUrl: gatewayBaseUrlSchema,
	models: z
		.record(
			z
				.string()
				.min(1)
				.max(200)
				.regex(/^\S+$/)
				.refine((id) => !Object.hasOwn(Object.prototype, id)),
			runnerProviderModelSchema.pick({ name: true, limit: true, cost: true }),
		)
		.refine(
			(models) =>
				Object.keys(models).length <= OPENCODE_IMPORT_MAX_MODELS_PER_GATEWAY,
			`At most ${OPENCODE_IMPORT_MAX_MODELS_PER_GATEWAY} models per gateway`,
		),
});

export const importOpenCodeGatewaysInputSchema = z.strictObject({
	expectedRevision: z.number().int().nonnegative(),
	gateways: z
		.array(
			openCodeGatewayImportSchema.extend({
				key: z.string().trim().min(1).max(10000),
			}),
		)
		.min(1)
		.max(OPENCODE_IMPORT_MAX_GATEWAYS),
});

const poolUsd = z.number().nonnegative().max(10_000_000);
export const providerCreditPoolSchema = z
	.strictObject({
		originalUsd: poolUsd.positive(),
		expiresAt: z.iso.datetime(),
		/**
		 * The AWS account the credits pay for. Clef then counts every Bedrock
		 * call the usage meter records for it, chats outside Work included.
		 */
		awsAccountId: z
			.string()
			.regex(/^\d{12}$/)
			.optional(),
		budget: z
			.strictObject({
				period: z.enum(["day", "week"]),
				usd: poolUsd.positive(),
			})
			.optional(),
		balance: z
			.strictObject({
				asOf: z.iso.datetime(),
				remainingUsd: poolUsd,
				/**
				 * The cautious spend since the start of the UTC budget window, which
				 * budget protection counts. It can exceed what the provider charged.
				 */
				windowSpentUsd: poolUsd.optional(),
				/** Spend the provider itself reported for that window, unadjusted. */
				reportedSpentUsd: poolUsd.optional(),
			})
			.optional(),
	})
	.superRefine((pool, ctx) => {
		if (pool.balance && pool.balance.remainingUsd > pool.originalUsd)
			ctx.addIssue({
				code: "custom",
				path: ["balance", "remainingUsd"],
				message: "Remaining credits exceed the original amount",
			});
		if (
			pool.budget &&
			pool.balance &&
			pool.balance.windowSpentUsd === undefined
		)
			ctx.addIssue({
				code: "custom",
				path: ["balance", "windowSpentUsd"],
				message: "A budget needs spend in the balance's UTC window",
			});
	});

export type ProviderCreditPool = z.infer<typeof providerCreditPoolSchema>;

export const creditPoolReadingSchema = z.object({
	id: z.string(),
	name: z.string(),
	asOf: z.iso.datetime().nullable(),
	expiresAt: z.iso.datetime(),
	originalUsd: poolUsd,
	remainingUsd: poolUsd.nullable(),
	budget: providerCreditPoolSchema.shape.budget,
	windowSpentUsd: z.number().nonnegative().nullable(),
	/**
	 * The next three are present only when the provider reports its own spend.
	 * `reportedSpentUsd` is null until it has reported the current window.
	 */
	reportedSpentUsd: z.number().nonnegative().nullable().optional(),
	/** Metered cost of runs finished in the window, each counted once. */
	measuredSpentUsd: z.number().nonnegative().nullable().optional(),
	/** Estimate: measured spend the provider has not reported yet. */
	unreportedSpentUsd: z.number().nonnegative().nullable().optional(),
	windowElapsed: z.number().min(0).max(1).nullable(),
	/** Present when recorded spend projects that the pool will run dry before expiry. */
	runwayHours: z.number().nonnegative().optional(),
	constraint: z.enum([
		"missing balance",
		"future balance",
		"stale balance",
		"expired",
		"spend unavailable",
		"balance exhausted",
		"budget exhausted",
		"ahead of budget",
		"available",
	]),
});

export type CreditPoolReading = z.infer<typeof creditPoolReadingSchema>;

/**
 * One provider instance ("codex", "claudeAgent", "opencode/azure"), used by
 * coding routes and, through `chatProviders`, by chat. Secrets are
 * organization secret names only, never keys.
 */
export const runnerProviderSchema = z
	.strictObject({
		name: z.string().trim().min(1).max(80),
		kind: RunnerProviderKindSchema,
		enabled: z.boolean(),
		/** How this provider is paid for, in plain words. */
		billing: z.string().trim().min(1).max(200),
		/** Spend this provider may use in a month, in US dollars. */
		monthlySpendLimitUsd: z.number().positive().max(10_000_000).optional(),
		creditPool: providerCreditPoolSchema
			.optional()
			.describe(
				"Optional vendor credits for this route provider. Refresh the USD balance and its observation time at least daily; Tedix refreshes a Bedrock pool with awsAccountId itself. Include provider spend so far in the UTC day or Monday-based week when setting a budget. Set awsAccountId on a Bedrock pool to count every call in that account, chats included, from the Bedrock usage meter.",
			),
		/**
		 * The owner's standing decision for an own key or gateway: a runner
		 * holding a live Attempt routed here gets its credential without asking
		 * for approval each time. The key, model and spend checks still apply.
		 */
		useForCodingWork: z.boolean().optional(),
		/** Settings of an `api_key` provider. */
		apiKey: RunnerProviderApiKeySchema.optional(),
		/** Settings of a `gateway` provider. */
		gateway: RunnerProviderGatewaySchema.optional(),
		/**
		 * Chat model providers this instance serves. Chat offers a catalog model
		 * only while an enabled provider lists its provider here.
		 */
		chatProviders: z
			.array(ModelProviderIdSchema)
			.max(8)
			.refine(
				(ids) => new Set(ids).size === ids.length,
				"Duplicate chat provider",
			)
			.optional(),
		/** Effort levels the provider accepts, strongest last. Empty means none. */
		efforts: z.array(providerEffortSchema).max(5),
		/** The direct runner that drives this provider, when it has one. */
		executor: executorSchema.optional(),
		/** The option that carries this provider's effort in a T3 route. */
		effortOption: z.enum(["reasoningEffort", "effort"]).optional(),
		/** Name its routes report ("openai"). Omit when models carry the provider ("azure/gpt-6.2"). */
		vendor: z.string().trim().min(1).max(80).optional(),
		/** Which price list its runs use, and the AWS or gateway account that owns it. */
		priceList: z
			.strictObject({
				provider: z.string().trim().min(1).max(80),
				account: z.string().trim().min(1).max(80).optional(),
				/** Price lists tried after the first when it has no rate for the model. */
				fallback: z.array(z.string().trim().min(1).max(80)).max(8).optional(),
			})
			.optional(),
		/** Default good-at line by model family, e.g. "opus" for every Opus model. */
		families: z
			.record(
				z.string().trim().min(1).max(80),
				z.string().trim().min(1).max(160),
			)
			.optional(),
		/** Models keyed by slug; for chat, by the catalog model id. */
		models: z
			.record(z.string().trim().min(1).max(200), runnerProviderModelSchema)
			.refine(
				(models) =>
					Object.keys(models).length <= RUNNER_POLICY_MAX_MODELS_PER_PROVIDER,
				`At most ${RUNNER_POLICY_MAX_MODELS_PER_PROVIDER} models per provider`,
			),
	})
	.superRefine((provider, ctx) => {
		if ((provider.kind === "api_key") !== Boolean(provider.apiKey))
			ctx.addIssue({
				code: "custom",
				path: ["apiKey"],
				message:
					provider.kind === "api_key"
						? "An API key provider needs its vendor and secret"
						: "Only an API key provider has API key settings",
			});
		if ((provider.kind === "gateway") !== Boolean(provider.gateway))
			ctx.addIssue({
				code: "custom",
				path: ["gateway"],
				message:
					provider.kind === "gateway"
						? "A gateway provider needs its gateway settings"
						: "Only a gateway provider has gateway settings",
			});
	});
export type RunnerProvider = z.infer<typeof runnerProviderSchema>;
