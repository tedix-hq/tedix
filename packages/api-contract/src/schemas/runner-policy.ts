import {
	isT3Executor,
	LEGACY_T3_EXECUTOR,
	currentExecutorName,
	storedExecutorName,
} from "../utils/legacy-executor-name";
import * as z from "zod";
import { DecisionModelSchema } from "./jev";
import {
	WorkItemKindSchema,
	WorkItemRiskLevelSchema,
	type WorkItemKind,
	type WorkItemRiskLevel,
} from "./work-items";
import { ModelProviderIdSchema, ModelRefSchema } from "./model-catalog";
import {
	BuiltInLocalExecutorSchema,
	ConfiguredLocalExecutorSchema,
	LocalExecutorSchema as executorSchema,
} from "./local-executor";

export const effortSchema = z.enum([
	"none",
	"minimal",
	"low",
	"medium",
	"high",
	"xhigh",
	"max",
	"model-default",
]);
export const permissionSchema = z.strictObject({
	sandbox: z
		.enum(["read-only", "workspace-write", "danger-full-access"])
		.optional(),
	approval: z
		.enum(["untrusted", "on-failure", "on-request", "never"])
		.optional(),
	mode: z.string().min(1).optional(),
});
export interface LaneExecutionSettings {
	effort?: z.infer<typeof effortSchema>;
	permission?: z.infer<typeof permissionSchema>;
}

/** Resolve once from the route, never from the owner's harness settings. */
export function executionSettings(
	executor: string,
	settings: LaneExecutionSettings = {},
): LaneExecutionSettings {
	const effort =
		settings.effort ??
		(executor === "devin" || executor === "cursor"
			? "model-default"
			: "medium");
	const permission = settings.permission ?? {};
	const invalid = (message: string): never => {
		throw new Error(`${executor}: ${message}`);
	};
	if (executor === "codex") {
		if (["max", "model-default"].includes(effort) || permission.mode)
			invalid(
				"unsupported effort or permission mode; use sandbox and approval",
			);
		return {
			effort,
			permission: {
				sandbox: permission.sandbox ?? "workspace-write",
				approval: permission.approval ?? "never",
			},
		};
	}
	if (permission.sandbox || permission.approval)
		invalid("sandbox and approval fields are only supported by Codex");
	if (executor === "claude-code") {
		if (!["low", "medium", "high", "xhigh", "max"].includes(effort))
			invalid("unsupported effort");
		const mode = permission.mode ?? "auto";
		if (
			![
				"default",
				"acceptEdits",
				"plan",
				"auto",
				"dontAsk",
				"bypassPermissions",
			].includes(mode)
		)
			invalid("unsupported permission mode");
		return { effort, permission: { mode } };
	}
	if (executor === "opencode") {
		const mode = permission.mode ?? "auto";
		if (!["auto", "reject"].includes(mode))
			invalid("permission mode must be auto or reject");
		if (effort === "model-default")
			invalid("choose an explicit model variant as effort");
		return { effort, permission: { mode } };
	}
	if (executor === "antigravity") {
		if (!["low", "medium", "high", "xhigh", "max"].includes(effort))
			invalid("unsupported effort");
		const mode = permission.mode ?? "accept-edits";
		if (!["accept-edits", "auto", "plan", "bypassPermissions"].includes(mode))
			invalid("unsupported permission mode");
		return { effort, permission: { mode } };
	}
	if (executor === "cursor") {
		// Cursor agent has no documented effort flag; the model decides.
		if (effort !== "model-default")
			invalid("Cursor has no supported effort launch flag; use model-default");
		// Headless turns cannot answer approval prompts: default to --force.
		const mode = permission.mode ?? "force";
		if (!["force", "default"].includes(mode))
			invalid("permission mode must be force or default");
		return { effort, permission: { mode } };
	}
	if (executor === "devin") {
		// Devin exposes thinking levels interactively, but no documented launch override.
		if (effort !== "model-default")
			invalid("Devin has no supported effort launch flag; use model-default");
		const mode = permission.mode ?? "normal";
		if (
			!["normal", "accept-edits", "smart", "dangerous", "autonomous"].includes(
				mode,
			)
		)
			invalid("unsupported permission mode");
		return { effort, permission: { mode } };
	}
	if (settings.effort || settings.permission)
		invalid("execution settings are not supported");
	return {};
}

export const t3OptionsSchema = z.record(
	z.string().min(1),
	z.union([z.string().min(1), z.boolean()]),
);

export function parseT3Model(value: string | undefined) {
	const separator = value?.indexOf("/") ?? -1;
	const provider = value?.slice(0, separator);
	const model = value?.slice(separator + 1);
	if (
		separator <= 0 ||
		!provider ||
		!/^[\w.-]{1,80}$/.test(provider) ||
		!model ||
		/\s/.test(model)
	)
		throw new Error('T3 routes need model "provider-instance/model"');
	return { provider, model };
}

export const routingTierSchema = z.enum(["mechanical", "general", "hard"]);
export type RoutingTier = z.infer<typeof routingTierSchema>;

export const runnerModelChoiceSchema = z.strictObject({
	difficulty: routingTierSchema.optional(),
	model: z.string().min(1).max(240),
	effort: effortSchema.optional(),
	options: z
		.strictObject({
			reasoningEffort: effortSchema.optional(),
			effort: effortSchema.optional(),
		})
		.optional(),
	unitCost: z.number().nonnegative().optional(),
	context: z.string().min(1).max(300).optional(),
	/** Accepted from older policies; Clef no longer reserves Work for frontier choices. */
	frontier: z.boolean().optional(),
});
export type RunnerModelChoice = z.infer<typeof runnerModelChoiceSchema>;

/**
 * Choices one tool's menu may offer: room for 16 per difficulty tier, so a
 * model can sit at two tiers with different effort.
 */
export const RUNNER_MENU_MAX_CHOICES = 48;

export function runnerChoiceEffort(choice: RunnerModelChoice) {
	return (
		choice.options?.reasoningEffort ?? choice.options?.effort ?? choice.effort
	);
}

export const runnerRoutingPickSchema = z.strictObject({
	decisionId: z.string().uuid().optional(),
	executor: executorSchema,
	model: z.string().min(1).max(240).nullable(),
	effort: effortSchema.nullable(),
	decider: z.enum(["Clef", "Jev"]),
	/** Older picks only: Clef explored instead of picking its best route. */
	explored: z.literal(true).optional(),
	reason: z.string().min(1).max(500),
});
export type RunnerRoutingPick = z.infer<typeof runnerRoutingPickSchema>;

export const laneLimitsSchema = z
	.strictObject({
		maxTurns: z.number().int().positive().optional(),
		maxTokens: z.number().int().nonnegative().optional(),
		timeoutSec: z.number().positive().optional(),
		maxCostUsd: z.number().nonnegative().optional(),
		/** Owner-supplied blended estimate, including cached input and output. */
		usdPerMillionTokens: z.number().positive().optional(),
	})
	.refine((limits) => !limits.maxCostUsd || !!limits.usdPerMillionTokens, {
		message: "maxCostUsd needs usdPerMillionTokens",
	});

export type LaneLimits = z.infer<typeof laneLimitsSchema>;
export const localExecutors = BuiltInLocalExecutorSchema.options;
export type LocalExecutor = z.infer<typeof executorSchema>;

const argument = z
	.string()
	.min(1)
	.max(4096)
	.regex(/^[^\0]+$/);
const flag = z.string().regex(/^--?[a-zA-Z0-9][a-zA-Z0-9-]*$/);
const modelId = z
	.string()
	.min(1)
	.max(120)
	.regex(/^[^-\s\0][^\s\0]*$/);
const configuredExecutorSchema = z.strictObject({
	name: z.string().trim().min(1).max(100),
	command: z.tuple(
		[
			argument.refine(
				(value) =>
					value.startsWith("/") || /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(value),
				"Use an absolute path or a command on PATH",
			),
		],
		argument,
	),
	provider: z.string().trim().min(1).max(80),
	model: modelId,
	modelFlag: flag.optional(),
	effortFlag: flag.optional(),
	limitMessages: z.array(z.string().trim().min(1).max(200)).max(20).optional(),
});
type ConfiguredExecutor = z.infer<typeof configuredExecutorSchema>;

export function configuredModelAllowed(
	definition: ConfiguredExecutor,
	model: string,
) {
	return (
		modelId.safeParse(model).success &&
		(definition.modelFlag !== undefined || model === definition.model)
	);
}

export function configuredExecutor(
	policy: {
		executorDefinitions?: Record<
			z.infer<typeof ConfiguredLocalExecutorSchema>,
			ConfiguredExecutor
		>;
	},
	id: string,
) {
	const key = ConfiguredLocalExecutorSchema.safeParse(id);
	return key.success ? policy.executorDefinitions?.[key.data] : undefined;
}

export const tediSlugSchema = z
	.string()
	.trim()
	.regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
const routingPolicyFields = z.strictObject({
	version: z.literal(1),
	nearLimitPercent: z.number().min(0).max(100),
	nearLimitPercentByExecutor: z
		.record(z.string().trim().min(1).max(80), z.number().min(0).max(100))
		.optional(),
	/** Weekly reserve by executor or provider ID. Zero turns pacing off. */
	paceReservePercent: z
		.record(z.string().trim().min(1).max(64), z.number().min(0).max(100))
		.optional(),
	paceLeadPercent: z.number().min(0).max(100).optional(),
	paceTaperHours: z.number().min(0).max(168).optional(),
	/** Remaining startup credits by executor/provider (or unqualified executor). */
	startupCredits: z
		.record(
			z.string().trim().min(1).max(200),
			z.strictObject({
				balanceUsd: z.number().nonnegative(),
				expiresAt: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
			}),
		)
		.optional(),
	signalMaxAgeMs: z.number().positive(),
	executorDefinitions: z
		.record(ConfiguredLocalExecutorSchema, configuredExecutorSchema)
		.refine(
			(definitions) => Object.keys(definitions).length <= 24,
			"At most 24 configured executors",
		)
		.optional(),
	rules: z
		.array(
			z.strictObject({
				name: z.string().min(1),
				/** Why this rule exists, in the owner's words; shown with the rule. */
				description: z.string().max(300).optional(),
				tags: z.array(z.string()),
				sizes: z.array(z.string()),
				risks: z.array(z.string()),
				complexities: z.array(z.string()).optional(),
				priorities: z.array(z.string()).optional(),
				dueWithinMinutes: z.number().positive().optional(),
				routes: z.array(
					z
						.strictObject({
							executor: executorSchema,
							model: z.string().min(1).optional(),
							/** Routes without a tier are tried after all eligible tiers. */
							tier: routingTierSchema.optional(),
							limits: laneLimitsSchema.optional(),
							effort: effortSchema.optional(),
							permission: permissionSchema.optional(),
							capabilities: z.array(z.string().min(1)).optional(),
							options: t3OptionsSchema.optional(),
						})
						.superRefine((route, context) => {
							try {
								if (
									!ConfiguredLocalExecutorSchema.safeParse(route.executor)
										.success
								)
									executionSettings(route.executor, route);
								if (isT3Executor(route.executor)) parseT3Model(route.model);
								else if (route.options)
									throw new Error(
										"Model options are supported only by the T3 runner",
									);
							} catch (error) {
								context.addIssue({ code: "custom", message: String(error) });
							}
						}),
				),
			}),
		)
		.min(1),
	budgetFiles: z.partialRecord(executorSchema, z.array(z.string())),
	/** Billing terms keyed by executor, executor/provider, or executor/provider/model. */
	attemptPricing: z
		.record(
			z.string().min(1).max(200),
			z.discriminatedUnion("basis", [
				z.strictObject({
					basis: z.literal("metered_rate"),
					rateScope: z.string().trim().min(1).max(200),
				}),
				z.strictObject({
					basis: z.literal("subscription_share"),
					monthlyPriceUsd: z.number().positive().max(100_000),
					window: z.string().trim().min(1).max(200).optional(),
					windowMinutes: z
						.number()
						.int()
						.positive()
						.max(31 * 24 * 60),
				}),
			]),
		)
		.optional(),
	/** Legacy setting accepted for stored policies. Clef and Jev pick eligible routes. */
	decide: z.enum(["clef", "rules"]).optional(),
	/**
	 * Which routes runners offer Clef. `rules`: the first matching rule's
	 * routes. `all`: every configured route that can run now; tags, size and
	 * risk count only as scoring features. `shadow` (default): run on `rules`
	 * and record Clef's pick from `all` beside it for comparison.
	 */
	routeOffer: z.enum(["rules", "shadow", "all"]).optional(),
	/** Each tool's strengths in the owner's words, offered to Clef. */
	tools: z
		.partialRecord(
			executorSchema,
			z.strictObject({
				strengths: z.string().min(1).max(300),
				/** Titles of tasks this tool did well, shown to the decision model. */
				examples: z.array(z.string().min(1).max(200)).max(5).optional(),
				/** Never offered while it runs this many tasks on this Mac. */
				maxRunning: z.number().int().positive().optional(),
				menu: z
					.array(runnerModelChoiceSchema)
					.min(1)
					.max(RUNNER_MENU_MAX_CHOICES)
					.optional(),
			}),
		)
		.optional(),
	/** Legacy decision model setting retained for stored policies. */
	decideModel: DecisionModelSchema.optional(),
	/** Legacy setting accepted for stored policies. A valid pick is used at any confidence. */
	clefMinConfidence: z.number().min(0).max(1).optional(),
	/** Retained for older runner policies. Current runners ignore this field. */
	explorationShare: z.number().min(0).max(1).optional(),
	opencodeModel: z
		.string()
		.regex(/^[^/\s]+\/[^\s]+$/)
		.optional(),
	tedi: tediSlugSchema.optional(),
	/**
	 * Native model pins for individual Work items. Tiered routing treats
	 * them as preferences unless the Work is explicitly kept on its tool.
	 */
	workModels: z
		.array(
			z.strictObject({
				workItemId: z.uuid(),
				executor: executorSchema,
				model: z.string().min(1),
			}),
		)
		.superRefine((pins, context) => {
			const seen = new Set<string>();
			for (const pin of pins) {
				const key = `${pin.workItemId} on ${pin.executor}`;
				if (seen.has(key))
					context.addIssue({
						code: "custom",
						message: `Duplicate model pin for ${key}`,
					});
				seen.add(key);
			}
		})
		.optional(),
});
type RoutingPolicyFields = z.infer<typeof routingPolicyFields>;

function validateRoutingPolicy(
	policy: Omit<RoutingPolicyFields, "budgetFiles"> &
		Partial<Pick<RoutingPolicyFields, "budgetFiles">>,
	context: z.RefinementCtx,
) {
	const requireDefinition = (id: string, path: (string | number)[]) => {
		if (
			ConfiguredLocalExecutorSchema.safeParse(id).success &&
			!configuredExecutor(policy, id)
		)
			context.addIssue({
				code: "custom",
				path,
				message: `Missing executor definition for ${id}`,
			});
	};
	for (const field of ["budgetFiles", "tools"] as const)
		for (const id of Object.keys(policy[field] ?? {}))
			requireDefinition(id, [field, id]);
	for (const [executor, tool] of Object.entries(policy.tools ?? {})) {
		const seen = new Set<string>();
		const definition = configuredExecutor(policy, executor);
		for (const [index, choice] of (tool?.menu ?? []).entries()) {
			try {
				const key = JSON.stringify([choice.model, runnerChoiceEffort(choice)]);
				if (seen.has(key)) throw new Error("Duplicate model and effort");
				seen.add(key);
				if (isT3Executor(executor)) {
					parseT3Model(choice.model);
					if (
						choice.effort ||
						(choice.options?.effort && choice.options.reasoningEffort)
					)
						throw new Error("Use one T3 effort option");
				} else {
					if (choice.options) throw new Error("Options belong to T3 choices");
					if (definition) {
						if (!configuredModelAllowed(definition, choice.model))
							throw new Error("The executor cannot select this model");
						if (
							choice.effort &&
							choice.effort !== "model-default" &&
							!definition.effortFlag
						)
							throw new Error("Set effortFlag to select reasoning effort");
					} else {
						executionSettings(executor, choice);
					}
				}
			} catch (error) {
				context.addIssue({
					code: "custom",
					path: ["tools", executor, "menu", index],
					message: String(error),
				});
			}
		}
	}
	for (const [index, pin] of (policy.workModels ?? []).entries()) {
		requireDefinition(pin.executor, ["workModels", index, "executor"]);
		const definition = configuredExecutor(policy, pin.executor);
		if (definition && !configuredModelAllowed(definition, pin.model))
			context.addIssue({
				code: "custom",
				path: ["workModels", index, "model"],
				message: "The configured executor cannot select this model",
			});
	}
	for (const [index, rule] of policy.rules.entries()) {
		for (const [routeIndex, route] of rule.routes.entries()) {
			const path = ["rules", index, "routes", routeIndex];
			requireDefinition(route.executor, [...path, "executor"]);
			const definition = configuredExecutor(policy, route.executor);
			if (!definition) continue;
			if (
				route.model !== undefined &&
				!configuredModelAllowed(definition, route.model)
			)
				context.addIssue({
					code: "custom",
					path: [...path, "model"],
					message: "The configured executor cannot select this model",
				});
			if (
				route.effort &&
				route.effort !== "model-default" &&
				!definition.effortFlag
			)
				context.addIssue({
					code: "custom",
					path: [...path, "effort"],
					message:
						"Set effortFlag in the executor definition to select reasoning effort",
				});
			if (route.permission)
				context.addIssue({
					code: "custom",
					path: [...path, "permission"],
					message:
						"Set the configured executor's permission flags in its command",
				});
			if (
				route.limits?.maxTurns ||
				route.limits?.maxTokens !== undefined ||
				route.limits?.maxCostUsd !== undefined
			)
				context.addIssue({
					code: "custom",
					path: [...path, "limits"],
					message: "Configured executors support only wall-clock limits",
				});
		}
	}
}
export const routingPolicySchema = routingPolicyFields.superRefine(
	validateRoutingPolicy,
);
export type RoutingPolicy = z.infer<typeof routingPolicySchema>;
export type AttemptPricing = NonNullable<
	RoutingPolicy["attemptPricing"]
>[string];

export function isMeteredT3Provider(
	executor: string | null | undefined,
	provider: string | null | undefined,
): boolean {
	return (
		isT3Executor(executor) &&
		(provider === "opencode" ||
			provider === "azure" ||
			provider === "azure-openai")
	);
}

export function resolveAttemptPricing(
	policy: Pick<RoutingPolicy, "attemptPricing"> | null | undefined,
	executor: string | null | undefined,
	provider?: string | null,
	model?: string | null,
): AttemptPricing | undefined {
	if (!policy?.attemptPricing || !executor) return undefined;
	const terms = policy.attemptPricing;
	const lookup = (key: string) =>
		terms[key] ??
		terms[storedExecutorName(key)] ??
		terms[currentExecutorName(key)];
	const providerTerms = provider
		? lookup(`${executor}/${provider}`)
		: undefined;
	const modelTerms =
		provider && model ? lookup(`${executor}/${provider}/${model}`) : undefined;
	if (isMeteredT3Provider(executor, provider)) {
		const pricing = modelTerms ?? providerTerms ?? lookup(executor);
		return pricing?.basis === "metered_rate" ? pricing : undefined;
	}
	if (isT3Executor(executor) && provider === "claudeAgent")
		return (
			modelTerms ?? providerTerms ?? terms["claude-code"] ?? lookup(executor)
		);
	return modelTerms ?? providerTerms ?? lookup(executor);
}

export const vaultSecretReferenceSchema = z
	.string()
	.trim()
	.min(8)
	.max(512)
	.regex(
		/^(?:op|pass):\/\/\S+$/,
		"Use a password manager reference starting with op:// or pass://; raw keys are never stored in organization policy",
	);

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

const opencodeModelDefinitionSchema = z.strictObject({
	id: z.string().trim().min(1).max(200).optional(),
	name: z.string().trim().min(1).max(200).optional(),
	family: z.string().trim().min(1).max(120).optional(),
	reasoning: z.boolean().optional(),
	temperature: z.boolean().optional(),
	attachment: z.boolean().optional(),
	tool_call: z.boolean().optional(),
	modalities: z
		.strictObject({
			input: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
			output: z.array(z.string().trim().min(1).max(40)).max(16).optional(),
		})
		.optional(),
	limit: modelTokenLimitsSchema.optional(),
	cost: modelTokenCostsSchema.optional(),
});

const opencodeProviderDefinitionSchema = z.strictObject({
	npm: z.string().trim().min(1).max(200).optional(),
	name: z.string().trim().min(1).max(120).optional(),
	options: z
		.record(
			z
				.string()
				.trim()
				.min(1)
				.max(80)
				.refine(
					(key) =>
						!/^(?:api[_-]?key|secret|token|password|authorization)$/i.test(key),
					"Credentials belong in secretRefs, never in provider options",
				),
			z.union([z.string().max(512), z.number().finite(), z.boolean()]),
		)
		.optional(),
	models: z
		.record(z.string().trim().min(1).max(120), opencodeModelDefinitionSchema)
		.optional(),
});

export const organizationOpencodeSetupSchema = z.strictObject({
	providers: z
		.record(z.string().trim().min(1).max(80), opencodeProviderDefinitionSchema)
		.optional(),
	secretRefs: z
		.record(
			z.string().trim().min(1).max(80),
			z.strictObject({
				apiKeyRef: vaultSecretReferenceSchema,
				metadata: z
					.record(z.string().trim().min(1).max(80), z.string().max(256))
					.optional(),
			}),
		)
		.optional(),
});
export type OrganizationOpencodeSetup = z.infer<
	typeof organizationOpencodeSetupSchema
>;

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
export type RunnerProviderModel = z.infer<typeof runnerProviderModelSchema>;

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
		region: z
			.string()
			.trim()
			.regex(
				/^[a-z]{2}(?:-[a-z]+)+-\d+$/,
				"Use an AWS region such as us-east-1",
			)
			.optional(),
		/** Azure OpenAI resource address, e.g. https://example.openai.azure.com. */
		endpoint: httpsUrlSchema.optional(),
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
export type RunnerProviderApiKey = z.infer<typeof RunnerProviderApiKeySchema>;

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
export const gatewayHeaderSecretRefsSchema = z
	.record(
		z
			.string()
			.regex(/^[A-Za-z][A-Za-z0-9-]{0,63}$/, "Use a plain header name")
			.refine(
				(name) =>
					!GATEWAY_RESERVED_HEADERS.has(name.toLowerCase()) &&
					!name.toLowerCase().startsWith("cf-aig-"),
				"This header is set by Tedix or carries the key",
			),
		organizationSecretRefSchema,
	)
	.refine((headers) => Object.keys(headers).length <= 10, "At most 10 headers")
	.refine(
		(headers) =>
			new Set(Object.keys(headers).map((name) => name.toLowerCase())).size ===
			Object.keys(headers).length,
		"A header name appears twice",
	);

export const RunnerProviderGatewaySchema = z.discriminatedUnion("type", [
	z.strictObject({
		type: z.literal("cloudflare-ai-gateway"),
		accountId: z.string().trim().min(1).max(64),
		gatewayId: z.string().trim().min(1).max(64),
		tokenSecretRef: organizationSecretRefSchema,
		headerSecretRefs: gatewayHeaderSecretRefsSchema.optional(),
	}),
	z.strictObject({
		type: z.literal("openai-compatible"),
		baseUrl: httpsUrlSchema,
		keySecretRef: organizationSecretRefSchema,
		headerSecretRefs: gatewayHeaderSecretRefsSchema.optional(),
	}),
]);

export const openCodeGatewayImportSchema = z.strictObject({
	name: z.string().trim().min(1).max(80),
	baseUrl: httpsUrlSchema.refine((value) => {
		const url = URL.parse(value);
		return url && !url.username && !url.password && !url.search && !url.hash;
	}, "Use an HTTPS address without credentials, query parameters or a fragment"),
	models: z.record(
		z
			.string()
			.min(1)
			.max(200)
			.regex(/^\S+$/)
			.refine((id) => !Object.hasOwn(Object.prototype, id)),
		runnerProviderModelSchema.pick({ name: true, limit: true, cost: true }),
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
		.min(1),
});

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
		models: z.record(
			z.string().trim().min(1).max(200),
			runnerProviderModelSchema,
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
	routing: routingPolicyFields
		.omit({
			budgetFiles: true,
			executorDefinitions: true,
		})
		.superRefine(validateRoutingPolicy),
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
			executor: LEGACY_T3_EXECUTOR,
			model: "codex/gpt-6.2-sol",
			options: { reasoningEffort: "high" },
		},
		{
			executor: LEGACY_T3_EXECUTOR,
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
	runners: [
		"any-local",
		...localExecutors.map((name) =>
			name === "t3" ? LEGACY_T3_EXECUTOR : name,
		),
	],
	routing: {
		version: 1,
		nearLimitPercent: 10,
		signalMaxAgeMs: 300_000,
		decide: "clef",
		tools: {
			[LEGACY_T3_EXECUTOR]: {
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
						executor: LEGACY_T3_EXECUTOR,
						model: "claudeAgent/claude-haiku-5-5",
					},
					{
						executor: LEGACY_T3_EXECUTOR,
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
						executor: LEGACY_T3_EXECUTOR,
						model: "codex/gpt-6.2-sol",
						options: { reasoningEffort: "medium" },
					},
					{
						executor: LEGACY_T3_EXECUTOR,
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
