import * as z from "zod";
import {
	WorkItemKindSchema,
	WorkItemRiskLevelSchema,
	type WorkItemKind,
	type WorkItemRiskLevel,
} from "@tedix/api-contract/schemas/work-item-fields";
import { ComputerLimitsSchema } from "./computer-limits";
import { ModelRefSchema } from "./model-catalog";
import { JudgeModelPolicySchema } from "./model-catalog-config";
import { LocalExecutorSchema as executorSchema } from "./local-executor";
import {
	localExecutors,
	type RoutingPolicy,
	organizationRoutingPolicySchema,
	isMeteredT3Provider,
} from "./runner-routing";
import {
	type runnerProviderModelSchema,
	RunnerProviderApiKeySchema,
	runnerProviderSchema,
	RUNNER_POLICY_MAX_PROVIDERS,
	type RunnerProvider,
	workersAiAccountIdError,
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
	modelUpgrades: z
		.strictObject({
			mode: z.enum(["automatic", "approval", "pinned"]),
			pinned: z.array(z.string().min(1)).optional(),
			approved: z.record(z.string(), z.string()).optional(),
		})
		.optional()
		.describe(
			"Inherited routes follow validated successors. Saved policies stay pinned unless enabled. Use full T3 model IDs for pins and exact old-to-new approvals.",
		),
	checks: runnerChecksSchema.optional(),
	// Executable commands are installed by the machine owner in a local routing file.
	routing: organizationRoutingPolicySchema.describe(
		"Each rule route or model menu entry can declare capabilities for Work placement. These do not grant access.",
	),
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
	/** Read back only with includeLimits; a save that leaves it out keeps it, null clears it. */
	computerLimits: ComputerLimitsSchema.nullish(),
	/** Work cost alert limit as a multiple of the first estimate. Defaults to 2. */
	workCostAlertHeadroom: z.number().min(1).max(100).optional(),
	/** Organization supervision rules skill ID or slug loaded by runners unless overridden locally. */
	rules: z.string().trim().min(1).max(120).optional(),
	/** Coding providers and their models, keyed by provider instance id. */
	providers: z
		.record(z.string().trim().min(1).max(80), runnerProviderSchema)
		.refine(
			(providers) =>
				Object.keys(providers).length <= RUNNER_POLICY_MAX_PROVIDERS,
			`At most ${RUNNER_POLICY_MAX_PROVIDERS} providers`,
		)
		.optional(),
	/** Model for conversation titles, default routing and conversation summaries. */
	backgroundModelRef: ModelRefSchema.optional(),
	/** Fixed model calibrated for blind evidence judging, independent of chat and background work. */
	judge: JudgeModelPolicySchema.optional(),
	/**
	 * "off": Tedix runs no AI billed to Tedix credits for the organization.
	 * Chat answers through a coding agent signed in on the sender's own
	 * machine; every other call uses the organization's own keys or gateway,
	 * or is refused. Omitted means on.
	 */
	tedixCredits: z.enum(["on", "off"]).optional(),
	/**
	 * What a call does when the organization's own key or gateway fails.
	 * "own_only" stops it; "tedix_included" lets it move to a model Tedix
	 * runs and bills. Omitted means "own_only". A call Tedix pays for never
	 * moves to the organization's own key or gateway.
	 */
	providerFallback: z.enum(["own_only", "tedix_included"]).optional(),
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

const subscriptionRoutes = [
	{ executor: "devin" },
	{ executor: "antigravity" },
	{ executor: "cursor", permission: { mode: "default" } },
] satisfies OrganizationRunnerPolicy["routing"]["rules"][number]["routes"];

const frontierRoutes: OrganizationRunnerPolicy["routing"]["rules"][number]["routes"] =
	[
		{
			executor: "t3",
			model: "codex/gpt-6.2-sol",
			options: { reasoningEffort: "high" },
		},
		{
			executor: "t3",
			model: "claudeAgent/claude-opus-5-6",
			options: { effort: "high" },
		},
		{ executor: "codex", model: "gpt-6.1-sol", effort: "high" },
		{ executor: "claude-code", effort: "high" },
		...subscriptionRoutes,
	];

const claudeFamilies = {
	opus: "hard or risky changes across several areas, design-heavy work, tricky debugging",
	sonnet: "general coding in one or two areas, tests, API handlers and screens",
	haiku: "small edits, wording, docs and simple read-only checks",
	fable:
		"large, long-running changes that need deep reasoning across the codebase",
};

/** Who pays for models Tedix runs, from the organization's side. */
export const INCLUDED_BILLING = "Tedix, from your credits";

const opencodeNamespace = (
	name: string,
	priceList: RunnerProvider["priceList"],
	extra: Partial<RunnerProvider> = {},
): RunnerProvider => ({
	name,
	kind: "local",
	enabled: true,
	billing: "The account your OpenCode uses",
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
		billing: "The account your OpenCode uses",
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
		{
			kind: "tedix_included",
			billing: INCLUDED_BILLING,
			chatProviders: ["azure-openai"],
		},
	),
	"opencode/amazon-bedrock": opencodeNamespace(
		"Amazon Bedrock",
		{ provider: "aws-bedrock" },
		{
			kind: "tedix_included",
			billing: INCLUDED_BILLING,
			chatProviders: ["aws-bedrock"],
			families: claudeFamilies,
		},
	),
	"workers-ai": {
		name: "Cloudflare Workers AI",
		kind: "tedix_included",
		enabled: true,
		billing: INCLUDED_BILLING,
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
		{ billing: "Your Google Cloud account" },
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
		// In local mode Tedi uses the launcher's published loopback models.
		// The transport still requires a configured local server and model ID.
		chatProviders: ["local-openai"],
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
					...subscriptionRoutes,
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
						model: "claudeAgent/claude-sonnet-5-6",
						options: { effort: "medium" },
					},
					{ executor: "codex", model: "gpt-6.1-sol" },
					{ executor: "claude-code" },
					...subscriptionRoutes,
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
export const getRunnerPolicyInputSchema = z
	.object({
		availableModels: z.array(z.string().min(1).max(160)).max(48).optional(),
		includeTemporaryPaceLead: z.boolean().optional(),
		includeLimits: z.boolean().optional(),
	})
	.optional();
const modelUpgradeSchema = z.object({
	from: z.string(),
	to: z.string(),
	stage: z.enum(["approval", "trial", "limited", "promoted", "held"]),
});
export type ModelUpgrade = z.infer<typeof modelUpgradeSchema>;
export const getRunnerPolicyResultSchema = z.object({
	modelUpgrades: z.array(modelUpgradeSchema).optional(),
	current: runnerPolicyRevisionSchema.nullable(),
	inherited: organizationRunnerPolicySchema.optional(),
});
export const listRunnerPolicyRevisionsInputSchema = z.strictObject({
	beforeRevision: z.number().int().positive().optional(),
	includeTemporaryPaceLead: z.boolean().optional(),
	includeLimits: z.boolean().optional(),
	limit: z
		.number()
		.int("limit must be an integer from 1 to 50")
		.min(1, "limit must be between 1 and 50")
		.max(50, "limit must be between 1 and 50")
		.default(20),
});
export const listRunnerPolicyRevisionsResultSchema = z.object({
	revisions: z.array(runnerPolicyRevisionSchema),
});
export const refreshAzureCreditsInputSchema = z.strictObject({
	providerId: z.string().min(1).max(200),
});
export const refreshAzureCreditsResultSchema = z.object({
	refreshed: z.boolean(),
});

export const setRunnerPolicyInputSchema = z.strictObject({
	expectedRevision: z.number().int().nonnegative().max(2147483646),
	policy: organizationRunnerPolicySchema.superRefine((policy, ctx) => {
		for (const [id, provider] of Object.entries(policy.providers ?? {})) {
			const message = workersAiAccountIdError(provider.apiKey);
			if (message)
				ctx.addIssue({
					code: "custom",
					path: ["providers", id, "apiKey", "accountId"],
					message,
				});
		}
	}),
	reason: z.string().trim().min(1).max(300).optional(),
});

/** The Settings page where an organization manages its coding providers and models. */
export const CODING_MODELS_ENTRY = "tedix:app/coding-models";
