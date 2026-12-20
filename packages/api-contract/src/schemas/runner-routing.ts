import * as z from "zod";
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
const boundarySchema = z.enum(["inspection", "development", "review"]);
export const permissionSchema = z.strictObject({
	boundary: boundarySchema.optional(),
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

/** Keep the boundary in the settings passed to the adapter and on resume. */
export function executionSettings(
	executor: string,
	settings: LaneExecutionSettings = {},
): LaneExecutionSettings & {
	effectivePermission?: NonNullable<LaneExecutionSettings["permission"]>;
	permissionLimits?: string;
} {
	const permission = settings.permission ?? {};
	const boundary = permission.boundary;
	if (boundary === undefined)
		return nativeExecutionSettings(executor, settings);
	boundarySchema.parse(boundary);
	if (permission.sandbox || permission.approval || permission.mode)
		throw new Error(
			`${executor}: use a boundary or native permissions, not both`,
		);

	const development = boundary === "development";
	let native: LaneExecutionSettings["permission"];
	let permissionLimits: string;
	switch (executor) {
		case "codex":
			native = {
				sandbox: development ? "workspace-write" : "read-only",
				approval: "never",
			};
			permissionLimits = development
				? "Local shell, writes in the checkout, network and external tools disabled, no approval prompts"
				: "Read-only local shell, network and external tools disabled, no approval prompts";
			break;
		case "claude-code":
			native = { mode: development ? "acceptEdits" : "dontAsk" };
			permissionLimits = development
				? "File reads and edits in the checkout, shell and network tools disabled, no approval prompts"
				: "File reads and search in the checkout, shell and network tools disabled, no approval prompts";
			break;
		case "opencode":
			throw new Error(
				`opencode: cannot enforce the ${boundary} boundary with the ACP adapter; rejecting prompts leaves preapproved tools available`,
			);
		default:
			throw new Error(
				`${executor}: cannot enforce the ${boundary} boundary without a supported native adapter`,
			);
	}
	const resolved = nativeExecutionSettings(executor, {
		effort: settings.effort,
		permission: native,
	});
	return {
		effort: resolved.effort,
		permission: { boundary },
		effectivePermission: native,
		permissionLimits,
	};
}

function nativeExecutionSettings(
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

export const runnerCapabilitySchema = z.enum([
	"computer-use",
	"browser",
	"demo-web",
	"demo-desktop",
	"persistent-reasoning",
	"long-context",
	"resume",
	"interrupt",
	"secrets",
]);
export const runnerCapabilitiesSchema = z.array(runnerCapabilitySchema);
export type RunnerCapability = z.infer<typeof runnerCapabilitySchema>;

export const runnerModelChoiceSchema = z.strictObject({
	difficulty: routingTierSchema.optional(),
	model: z.string().min(1).max(240),
	capabilities: runnerCapabilitiesSchema.optional(),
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

export function runnerChoiceEffort(
	choice: Pick<RunnerModelChoice, "options" | "effort">,
) {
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
const reserveByProvider = z.record(
	z.string().trim().min(1).max(64),
	z.number().min(0).max(100),
);
const routingPolicyFields = z.strictObject({
	version: z.literal(1),
	nearLimitPercent: z.number().min(0).max(100),
	nearLimitPercentByExecutor: z
		.record(z.string().trim().min(1).max(80), z.number().min(0).max(100))
		.optional(),
	/** Minimum weekly reserve by executor or provider ID. Zero turns pacing off. */
	paceReservePercent: reserveByProvider.optional(),
	/** Additional reserve floors keyed by the Work's accountable user. */
	paceReservePercentByOwner: z
		.record(z.string().trim().min(1).max(128), reserveByProvider)
		.optional(),
	paceLeadPercent: z.number().min(0).max(100).optional(),
	paceTaperHours: z.number().min(0).max(168).optional(),
	/** Remaining startup credits by executor/provider, e.g. t3/opencode/azure. */
	startupCredits: z
		.record(
			z.string().trim().min(1).max(200),
			z.strictObject({
				balanceUsd: z.number().nonnegative(),
				expiresAt: z.union([z.iso.date(), z.iso.datetime({ offset: true })]),
			}),
		)
		.optional(),
	/** Routes explicitly using the same account on one runner machine. */
	sharedAccountSlots: z
		.record(
			tediSlugSchema.max(64),
			z.strictObject({
				routes: z.array(z.string().trim().min(1).max(200)).min(1).max(32),
				maxRunning: z.number().int().min(1).max(100),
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
							// Existing routes can also name custom organization and machine capabilities.
							capabilities: z
								.array(z.string().min(1))
								.optional()
								.describe(
									`Route capabilities including ${runnerCapabilitySchema.options.join(", ")}`,
								),
							options: t3OptionsSchema.optional(),
						})
						.superRefine((route, context) => {
							try {
								if (
									!ConfiguredLocalExecutorSchema.safeParse(route.executor)
										.success
								)
									executionSettings(route.executor, route);
								if (route.executor === "t3") parseT3Model(route.model);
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
	const accountRoutes = new Set<string>();
	for (const [name, pool] of Object.entries(policy.sharedAccountSlots ?? {})) {
		for (const route of pool.routes) {
			if (accountRoutes.has(route))
				context.addIssue({
					code: "custom",
					path: ["sharedAccountSlots", name, "routes"],
					message: `Route ${route} can use only one shared account`,
				});
			accountRoutes.add(route);
		}
	}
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
				if (executor === "t3") {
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
		const boundary = rule.routes.find((route) => route.permission?.boundary)
			?.permission?.boundary;
		for (const [routeIndex, route] of rule.routes.entries()) {
			const path = ["rules", index, "routes", routeIndex];
			if (boundary && route.permission?.boundary !== boundary)
				context.addIssue({
					code: "custom",
					path: [...path, "permission"],
					message: `Every route in this rule must use the ${boundary} boundary`,
				});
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
				route.limits?.maxTokens ||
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

// An organization policy cannot install machine-local commands or budget files.
export const organizationRoutingPolicySchema = routingPolicyFields
	.omit({
		budgetFiles: true,
		executorDefinitions: true,
	})
	.superRefine(validateRoutingPolicy);

export function isMeteredT3Provider(
	executor: string | null | undefined,
	provider: string | null | undefined,
): boolean {
	return (
		executor === "t3" &&
		(provider === "opencode" ||
			provider === "azure" ||
			provider === "azure-openai")
	);
}
