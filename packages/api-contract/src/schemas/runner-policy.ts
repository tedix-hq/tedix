import * as z from "zod";
import {
	WorkItemKindSchema,
	WorkItemRiskLevelSchema,
	type WorkItemKind,
	type WorkItemRiskLevel,
} from "./work-items";
import { ModelRefSchema } from "./model-catalog";
import { LocalExecutorSchema as executorSchema } from "./local-executor";
import {
	localExecutors,
	type RoutingPolicy,
	organizationRoutingPolicySchema,
	isMeteredT3Provider,
} from "./runner-routing";
import {
	organizationOpencodeSetupSchema,
	type runnerProviderModelSchema,
	RunnerProviderApiKeySchema,
	RunnerProviderGatewaySchema,
	runnerProviderSchema,
	type RunnerProvider,
} from "./runner-providers";

export type AttemptPricing = NonNullable<
	RoutingPolicy["attemptPricing"]
>[string];

export function resolveAttemptPricing(
	policy: Pick<RoutingPolicy, "attemptPricing"> | null | undefined,
	executor: string | null | undefined,
	provider?: string | null,
	model?: string | null,
): AttemptPricing | undefined {
	if (!policy?.attemptPricing || !executor) return undefined;
	const terms = policy.attemptPricing;
	const lookup = (key: string) => terms[key];
	const providerTerms = provider
		? lookup(`${executor}/${provider}`)
		: undefined;
	const modelTerms =
		provider && model ? lookup(`${executor}/${provider}/${model}`) : undefined;
	if (isMeteredT3Provider(executor, provider)) {
		const pricing = modelTerms ?? providerTerms ?? lookup(executor);
		return pricing?.basis === "metered_rate" ? pricing : undefined;
	}
	if (executor === "t3" && provider === "claudeAgent")
		return (
			modelTerms ?? providerTerms ?? terms["claude-code"] ?? lookup(executor)
		);
	return modelTerms ?? providerTerms ?? lookup(executor);
}

export type RunnerProviderModel = z.infer<typeof runnerProviderModelSchema>;
export type RunnerProviderApiKey = z.infer<typeof RunnerProviderApiKeySchema>;
export type RunnerProviders = Record<string, RunnerProvider>;

export const runnerExecutorSchema = z.union([
	executorSchema,
	z.literal("any-local"),
]);
/**
 * When the asynchronous production verification pass runs: after each green
 * Ship deploy, hourly, or never. It bundles recently completed Work, checks
 * the live behaviour and files Fix Work; it never holds or reopens Work.
 */
export const ProductionVerificationCadenceSchema = z.enum([
	"after_release",
	"hourly",
	"off",
]);
export type ProductionVerificationCadence = z.infer<
	typeof ProductionVerificationCadenceSchema
>;

export const defaultRunnerChecks = {
	required: true,
	deadlineHours: 24,
	maxRounds: 3,
	waitForDeploy: true,
	differentModel: true,
	ownerOnly: [] as string[],
	reviewRisks: ["high", "critical"] as WorkItemRiskLevel[],
	reviewKinds: [] as WorkItemKind[],
	verification: "after_release" as ProductionVerificationCadence,
} as const;

const runnerChecksSchema = z.strictObject({
	required: z.boolean().optional(),
	deadlineHours: z
		.number()
		.positive()
		.max(24 * 365)
		.optional(),
	maxRounds: z.number().int().positive().optional(),
	waitForDeploy: z.boolean().optional(),
	differentModel: z.boolean().optional(),
	/** Required authorities whose Work only its accountable owner may complete. */
	ownerOnly: z.array(z.string().trim().min(1).max(200)).max(50).optional(),
	/** Risk levels whose Work waits for an independent check before it completes. */
	reviewRisks: z.array(WorkItemRiskLevelSchema).max(4).optional(),
	/** Work kinds that wait for an independent check whatever their risk. */
	reviewKinds: z.array(WorkItemKindSchema).max(20).optional(),
	verification: ProductionVerificationCadenceSchema.optional(),
});

export type RunnerChecks = Required<z.infer<typeof runnerChecksSchema>>;

export const organizationRunnerPolicySchema = z.strictObject({
	checks: runnerChecksSchema.optional(),
	// Executable commands are installed by the machine owner in a local routing file.
	routing: organizationRoutingPolicySchema,
	runners: z
		.array(runnerExecutorSchema)
		.max(localExecutors.length + 1 + 24)
		.refine(
			(runners) => new Set(runners).size === runners.length,
			"Duplicate runner",
		),
	/** When true, enrolled runners on connected machines share `any-local` tasks selected by routing. */
	coordinated: z.boolean().optional(),
	/** "off" disables machine write tools even on machines that have enabled them locally. */
	machineWriteMode: z.enum(["allow", "off"]).optional(),
	/** Work cost alert limit as a multiple of the first estimate. Defaults to 2. */
	workCostAlertHeadroom: z.number().min(1).max(100).optional(),
	/** Organization supervision rules skill ID or slug loaded by runners unless overridden locally. */
	rules: z.string().trim().min(1).max(120).optional(),
	/** Non-secret OpenCode provider catalog and vault secret references synced onto connected machines. */
	opencodeSetup: organizationOpencodeSetupSchema.optional(),
	/** Coding providers and their models, keyed by provider instance id. */
	providers: z
		.record(z.string().trim().min(1).max(80), runnerProviderSchema)
		.optional(),
	/** Model for conversation titles, default routing and conversation summaries. */
	backgroundModelRef: ModelRefSchema.optional(),
	/**
	 * "off": Tedix runs no AI billed to Tedix credits for the organization.
	 * Chat answers through a coding agent signed in on the sender's own
	 * machine; every other call uses the organization's own keys or gateway,
	 * or is refused. Omitted means on.
	 */
	tedixCredits: z.enum(["on", "off"]).optional(),
	/**
	 * The order sources are tried in, by provider instance id, first choice
	 * first. Providers it does not name follow in their listed order.
	 */
	sourceOrder: z
		.array(z.string().trim().min(1).max(80))
		.max(64)
		.refine(
			(ids) => new Set(ids).size === ids.length,
			"Duplicate source in the order",
		)
		.optional(),
});
export type OrganizationRunnerPolicy = z.infer<
	typeof organizationRunnerPolicySchema
>;

const frontierRoutes: OrganizationRunnerPolicy["routing"]["rules"][number]["routes"] =
	[
		{
			executor: "t3",
			model: "codex/gpt-6.2-sol",
			options: { reasoningEffort: "high" },
		},
		{
			executor: "t3",
			model: "claudeAgent/claude-opus-5-5",
			options: { effort: "high" },
		},
		{ executor: "codex", model: "gpt-6.1-sol", effort: "high" },
		{ executor: "claude-code", effort: "high" },
	];

const claudeFamilies = {
	opus: "hard or risky changes across several areas, design-heavy work, tricky debugging",
	sonnet: "general coding in one or two areas, tests, API handlers and screens",
	haiku: "small edits, wording, docs and simple read-only checks",
	fable:
		"large, long-running changes that need deep reasoning across the codebase",
};

const opencodeNamespace = (
	name: string,
	priceList: RunnerProvider["priceList"],
	extra: Partial<RunnerProvider> = {},
): RunnerProvider => ({
	name,
	kind: "local",
	enabled: true,
	billing: "Azure startup credits",
	efforts: [],
	executor: "opencode",
	priceList,
	models: {},
	...extra,
});

/**
 * Providers every organization starts with; its own policy edits them.
 * Chat runs on Tedix's own Azure, Bedrock and Cloudflare accounts, so those
 * providers are included with Tedix and serve both chat and coding.
 */
const platformProviders: RunnerProviders = {
	codex: {
		name: "Codex",
		kind: "subscription",
		enabled: true,
		billing: "ChatGPT Pro plan (weekly allowance)",
		efforts: ["low", "medium", "high", "xhigh"],
		effortOption: "reasoningEffort",
		executor: "codex",
		vendor: "openai",
		priceList: { provider: "openai", fallback: ["azure-openai"] },
		models: {},
	},
	claudeAgent: {
		name: "Claude",
		kind: "subscription",
		enabled: true,
		billing: "Claude plan (weekly allowance)",
		efforts: ["low", "medium", "high", "xhigh", "max"],
		effortOption: "effort",
		executor: "claude-code",
		vendor: "anthropic",
		priceList: { provider: "anthropic" },
		families: claudeFamilies,
		models: {},
	},
	opencode: {
		name: "OpenCode",
		kind: "local",
		enabled: true,
		billing: "Azure startup credits",
		efforts: [],
		executor: "opencode",
		priceList: {
			provider: "openai",
			fallback: ["azure-openai", "anthropic", "google"],
		},
		families: claudeFamilies,
		models: {},
	},
	"opencode/azure": opencodeNamespace(
		"Azure OpenAI",
		{ provider: "azure-openai", fallback: ["openai"] },
		{ kind: "tedix_included", chatProviders: ["azure-openai"] },
	),
	"opencode/amazon-bedrock": opencodeNamespace(
		"Amazon Bedrock",
		{ provider: "aws-bedrock" },
		{
			kind: "tedix_included",
			billing: "AWS startup credits",
			chatProviders: ["aws-bedrock"],
			families: claudeFamilies,
		},
	),
	"workers-ai": {
		name: "Cloudflare Workers AI",
		kind: "tedix_included",
		enabled: true,
		billing: "Cloudflare credits",
		efforts: [],
		chatProviders: ["workers-ai", "cloudflare"],
		models: {},
	},
	"opencode/anthropic": opencodeNamespace(
		"OpenCode on Anthropic",
		{ provider: "anthropic" },
		{ billing: "Anthropic API", families: claudeFamilies },
	),
	"opencode/google-vertex": opencodeNamespace(
		"OpenCode on Google Vertex",
		{ provider: "google-vertex", fallback: ["google"] },
		{ billing: "Google Cloud credits" },
	),
	"opencode/google": opencodeNamespace(
		"OpenCode on Google",
		{ provider: "google-vertex", fallback: ["google"] },
		{ billing: "Google Gemini API" },
	),
	"opencode/openai": opencodeNamespace(
		"OpenCode on OpenAI",
		{ provider: "openai", fallback: ["azure-openai"] },
		{ billing: "OpenAI API" },
	),
	antigravity: {
		name: "Antigravity",
		kind: "subscription",
		enabled: true,
		billing: "Google Gemini via Antigravity",
		efforts: [],
		executor: "antigravity",
		vendor: "google",
		priceList: { provider: "google", fallback: ["google-vertex"] },
		models: {},
	},
	acpRegistry_devin: {
		name: "Devin",
		kind: "subscription",
		enabled: true,
		billing: "Devin Max plan (weekly allowance)",
		efforts: [],
		executor: "devin",
		vendor: "devin",
		models: {},
	},
	cursor: {
		name: "Cursor",
		kind: "subscription",
		enabled: true,
		billing: "Cursor plan",
		efforts: [],
		executor: "cursor",
		vendor: "cursor",
		models: {},
	},
	tedi: {
		name: "Tedi",
		kind: "tedix_included",
		enabled: true,
		billing: "Included with Tedix",
		efforts: [],
		executor: "tedi",
		vendor: "tedix",
		models: {},
	},
};

export const platformRunnerPolicy: OrganizationRunnerPolicy = {
	providers: platformProviders,
	runners: ["any-local", ...localExecutors],
	routing: {
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		decide: "clef",
		tools: {
			t3: {
				strengths:
					"Can choose a model for quick routine tasks or for work that needs deep analysis and careful judgment.",
			},
			codex: {
				strengths:
					"Good at investigating problems, checking results, and carrying out changes across several files or steps.",
			},
			"claude-code": {
				strengths:
					"Good at reviewing complex material, comparing options, and writing clear explanations.",
			},
		},
		rules: [
			{
				name: "hard",
				tags: ["security", "multi-file", "architecture"],
				sizes: ["large"],
				risks: ["high", "critical"],
				routes: frontierRoutes,
			},
			{
				name: "important",
				tags: [],
				sizes: [],
				risks: [],
				priorities: ["high", "urgent"],
				routes: frontierRoutes,
			},
			{
				name: "mechanical",
				tags: ["mechanical", "formatting", "docs"],
				sizes: ["small"],
				risks: [],
				routes: [
					{
						executor: "t3",
						model: "claudeAgent/claude-haiku-5-5",
					},
					{
						executor: "t3",
						model: "codex/gpt-6.2-sol",
						options: { reasoningEffort: "low" },
					},
					{ executor: "codex", model: "gpt-6.1-sol", effort: "low" },
					{ executor: "claude-code", model: "haiku", effort: "low" },
				],
			},
			{
				name: "general",
				tags: [],
				sizes: [],
				risks: [],
				routes: [
					{
						executor: "t3",
						model: "codex/gpt-6.2-sol",
						options: { reasoningEffort: "medium" },
					},
					{
						executor: "t3",
						model: "claudeAgent/claude-sonnet-5-5",
						options: { effort: "medium" },
					},
					{ executor: "codex", model: "gpt-6.1-sol" },
					{ executor: "claude-code" },
				],
			},
		],
	},
};

export const runnerPolicyRevisionSchema = z.object({
	revision: z.number().int().positive(),
	updatedAt: z.iso.datetime(),
	updatedBy: z.string().min(1),
	reason: z.string().nullable().optional(),
	policy: organizationRunnerPolicySchema,
});
export type RunnerPolicyRevision = z.infer<typeof runnerPolicyRevisionSchema>;
export const getRunnerPolicyResultSchema = z.object({
	current: runnerPolicyRevisionSchema.nullable(),
	inherited: organizationRunnerPolicySchema.optional(),
});
export const listRunnerPolicyRevisionsInputSchema = z.strictObject({
	beforeRevision: z.number().int().positive().optional(),
});
export const listRunnerPolicyRevisionsResultSchema = z.object({
	revisions: z.array(runnerPolicyRevisionSchema),
});
/** Check a customer AI gateway before it is saved: list its models, run one call. */
export const testRunnerGatewayInputSchema = z.strictObject({
	gateway: RunnerProviderGatewaySchema,
	/** Model to call for the test; the first listed model when omitted. */
	model: z.string().trim().min(1).max(200).optional(),
});
/** What a provider test found, in the words the Providers page shows. */
export const providerTestStatusSchema = z.enum([
	"ok",
	"auth_failed",
	"unreachable",
	"no_models",
]);
export const verifySavedGatewayResultSchema = z.strictObject({
	status: providerTestStatusSchema,
	modelRef: z.string(),
	listedModelCount: z.number().int().nonnegative(),
	ok: z.boolean(),
	latencyMs: z.number().int().nonnegative(),
});
export const testRunnerGatewayResultSchema = z.strictObject({
	status: providerTestStatusSchema,
	/** Model ids the gateway lists; empty when it has no model list. */
	models: z.array(z.string()).max(500),
	/** Why the list is missing (the admin then adds model ids by hand). */
	modelsError: z.string().max(300).optional(),
	call: z.strictObject({
		ok: z.boolean(),
		model: z.string().nullable(),
		latencyMs: z.number().int().nonnegative(),
		/** The gateway's own words, never the key. */
		error: z.string().max(300).optional(),
	}),
});
/** One live test call with an organization's own key, before it is saved as a provider. */
export const testProviderKeyInputSchema = z.strictObject({
	apiKey: RunnerProviderApiKeySchema,
	/** Model to call; a small model of the vendor when omitted. */
	model: z.string().trim().min(1).max(200).optional(),
});
export const testProviderKeyResultSchema = z.strictObject({
	ok: z.boolean(),
	status: providerTestStatusSchema,
	/** Model ids the key can use, where the vendor lists them; empty otherwise. */
	models: z.array(z.string()).max(500),
	model: z.string().nullable(),
	latencyMs: z.number().int().nonnegative(),
	/** The vendor's own words, never the key. */
	error: z.string().max(300).optional(),
	/** The AWS account a Bedrock key belongs to. */
	accountId: z.string().max(64).optional(),
});
export const listProviderKeyModelsInputSchema = z.strictObject({
	providerId: z.string().trim().min(1).max(80),
});
export const listProviderKeyModelsResultSchema = z.strictObject({
	models: z.array(z.string()),
});
/** Estimated spend this month of each own-key provider whose usage Tedix can attribute. */
export const providerKeySpendResultSchema = z.strictObject({
	since: z.iso.datetime(),
	checks: z.array(
		z.strictObject({
			providerId: z.string(),
			checkedAt: z.iso.datetime(),
			ok: z.boolean(),
		}),
	),
	providers: z.array(
		z.strictObject({
			providerId: z.string(),
			costUsd: z.number().nonnegative(),
			calls: z.number().int().nonnegative(),
			/** Newest recorded successful call; null when none is recorded. */
			lastSuccessAt: z.string().nullable(),
			/** Newest recorded failed call, with the model it asked for. */
			lastErrorAt: z.string().nullable(),
			lastErrorModel: z.string().nullable(),
			/** This month's spend per UTC day (`YYYY-MM-DD`), oldest first. */
			daily: z.array(
				z.strictObject({
					day: z.string(),
					costUsd: z.number().nonnegative(),
					calls: z.int().nonnegative(),
				}),
			),
			/** This month's tokens, calls and spend per model, costliest first. */
			models: z.array(
				z.strictObject({
					model: z.string(),
					tokens: z.int().nonnegative(),
					calls: z.int().nonnegative(),
					costUsd: z.number().nonnegative(),
				}),
			),
		}),
	),
});
export const setRunnerPolicyInputSchema = z.strictObject({
	expectedRevision: z.number().int().nonnegative().max(2147483646),
	policy: organizationRunnerPolicySchema,
	reason: z.string().trim().min(1).max(300).optional(),
});
export const restoreRunnerProvidersInputSchema = z.strictObject({
	expectedRevision: z.number().int().positive().max(2147483646),
	revision: z.number().int().nonnegative().max(2147483646),
});

/** A runner asks for the credential of the own key or gateway its admitted Attempt was routed to. */
export const issueAttemptProviderCredentialInputSchema = z.strictObject({
	id: z.uuid(),
	attemptId: z.uuid(),
	provider: z
		.string()
		.regex(/^(?:key|gateway)\/[a-z0-9-]+$/)
		.describe(
			"The own-key or gateway provider the Attempt's route names, e.g. key/aws-bedrock or gateway/acme",
		),
});
/**
 * A credential for one Attempt that expires on its own; the organization's key
 * itself never leaves Tedix. Bedrock uses temporary AWS session credentials.
 * Anthropic, OpenAI, Gemini API, Azure OpenAI and gateways use the relay at
 * `baseUrl` while the Attempt is live, for its routed model and within the
 * provider's spend limit. The relay calls an Azure key's own resource, on the
 * deployment named by the model.
 */
export const issueAttemptProviderCredentialResultSchema = z.discriminatedUnion(
	"vendor",
	[
		z.strictObject({
			provider: z.string(),
			vendor: z.literal("aws-bedrock"),
			region: z.string(),
			accountId: z.string(),
			accessKeyId: z.string(),
			secretAccessKey: z.string(),
			sessionToken: z.string(),
			expiresAt: z.iso.datetime(),
		}),
		z.strictObject({
			provider: z.string(),
			vendor: z.enum([
				"gateway",
				"anthropic",
				"openai",
				"google",
				"azure-openai",
			]),
			model: z.string(),
			baseUrl: z.url(),
			apiKey: z.string(),
			expiresAt: z.iso.datetime(),
		}),
	],
);

/** The Settings page where an organization manages its coding providers and models. */
export const CODING_MODELS_ENTRY = "tedix:app/coding-models";
