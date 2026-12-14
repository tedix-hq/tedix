import {
	type OrganizationRunnerPolicy,
	type RunnerProviders,
	organizationRunnerPolicySchema,
} from "@tedix/api-contract/schemas/runner-policy";
import {
	type RunnerProvider,
	type RunnerProviderKind,
} from "@tedix/api-contract/schemas/runner-providers";
import {
	type LocalExecutor,
	type RoutingTier,
	type RunnerModelChoice,
} from "@tedix/api-contract/schemas/runner-routing";
import { orderedProviders } from "@tedix/api-contract/utils/runner-providers";

export const ROUTING_TIERS: readonly RoutingTier[] = [
	"mechanical",
	"general",
	"hard",
] as const;

export const TIER_LABELS: Record<RoutingTier, string> = {
	mechanical: "Mechanical",
	general: "General",
	hard: "Hard",
};

export const TIER_DESCRIPTIONS: Record<RoutingTier, string> = {
	mechanical: "Small edits, formatting, docs, and routine fixes",
	general: "Everyday feature work and standard bug fixes",
	hard: "Large, high-risk, security, or multi-file architecture work",
};

export type EffortLevel = NonNullable<RunnerModelChoice["effort"]>;

export const DEFAULT_EFFORT_SENTINEL = "__default__";

export const EFFORT_LABELS: Record<string, string> = {
	[DEFAULT_EFFORT_SENTINEL]: "Model default",
	low: "Low",
	medium: "Medium",
	high: "High",
	xhigh: "Extra high",
	max: "Max",
};

export function toggleDirectRunner(
	policy: OrganizationRunnerPolicy,
	executor: LocalExecutor,
	enabled: boolean,
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	if (enabled) {
		if (!cloned.runners.includes(executor)) {
			cloned.runners.push(executor);
		}
	} else {
		cloned.runners = cloned.runners.filter((r) => r !== executor);
	}
	return organizationRunnerPolicySchema.parse(cloned);
}

export function updateClefDecisionSettings(
	policy: OrganizationRunnerPolicy,
	next: {
		decide?: "clef" | "rules";
		clefMinConfidence?: number;
	},
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	if (next.decide !== undefined) cloned.routing.decide = next.decide;
	if (next.clefMinConfidence !== undefined)
		cloned.routing.clefMinConfidence = next.clefMinConfidence;
	return organizationRunnerPolicySchema.parse(cloned);
}

export function updateOrganizationSupervisionSettings(
	policy: OrganizationRunnerPolicy,
	next: {
		coordinated?: boolean;
		rules?: string | null;
	},
): OrganizationRunnerPolicy {
	const cloned: OrganizationRunnerPolicy = structuredClone(policy);
	if (next.coordinated !== undefined) {
		cloned.coordinated = next.coordinated;
	}
	if (next.rules !== undefined) {
		const trimmed = next.rules?.trim() ?? "";
		if (trimmed) cloned.rules = trimmed;
		else delete cloned.rules;
	}
	return organizationRunnerPolicySchema.parse(cloned);
}

/** Switch Tedix credits on or off; off means Tedix runs no AI it bills for the organization. */
export function setTedixCredits(
	policy: OrganizationRunnerPolicy,
	on: boolean,
): OrganizationRunnerPolicy {
	const { tedixCredits: _previous, ...rest } = policy;
	return on ? rest : { ...rest, tedixCredits: "off" };
}

/** Let a failing own key or gateway fall back to Tedix included, or stop the call. */
export function setProviderFallback(
	policy: OrganizationRunnerPolicy,
	tedixIncluded: boolean,
): OrganizationRunnerPolicy {
	const { providerFallback: _previous, ...rest } = policy;
	return tedixIncluded ? { ...rest, providerFallback: "tedix_included" } : rest;
}

/** Move one source a place up or down; the whole order is saved. */
export function moveSource(
	policy: OrganizationRunnerPolicy,
	providers: RunnerProviders,
	providerId: string,
	direction: -1 | 1,
): OrganizationRunnerPolicy {
	const ids = orderedProviders(providers, policy.sourceOrder).map(([id]) => id);
	const from = ids.indexOf(providerId);
	const to = from + direction;
	if (from < 0 || to < 0 || to >= ids.length) return policy;
	[ids[from], ids[to]] = [ids[to]!, ids[from]!];
	return { ...policy, sourceOrder: ids };
}

/** Drivers an organization can add a provider for, as the Add provider dialog offers them. */
export interface ProviderTemplate {
	key: string;
	label: string;
	/** The provider id a new instance starts from. */
	id: string;
	provider: Omit<RunnerProvider, "name" | "models">;
}

/** How each provider kind reads on the Models page. */
export const PROVIDER_KIND_LABELS: Record<RunnerProviderKind, string> = {
	tedix_included: "Included with Tedix",
	api_key: "Own API key",
	gateway: "Own AI gateway",
	subscription: "Plan on a runner",
	local: "On your machines",
};

const openCodeTemplate = (
	key: string,
	label: string,
	namespace: string,
	provider: Pick<RunnerProvider, "billing" | "priceList">,
): ProviderTemplate => ({
	key,
	label,
	id: `opencode/${namespace}`,
	provider: {
		kind: "local",
		enabled: true,
		efforts: [],
		executor: "opencode",
		...provider,
	},
});

export const PROVIDER_TEMPLATES: readonly ProviderTemplate[] = [
	{
		key: "codex",
		label: "Codex",
		id: "codex",
		provider: {
			kind: "subscription",
			enabled: true,
			billing: "ChatGPT plan",
			efforts: ["low", "medium", "high", "xhigh"],
			effortOption: "reasoningEffort",
			executor: "codex",
			vendor: "openai",
			priceList: { provider: "openai", fallback: ["azure-openai"] },
		},
	},
	{
		key: "claude",
		label: "Claude",
		id: "claudeAgent",
		provider: {
			kind: "subscription",
			enabled: true,
			billing: "Claude plan",
			efforts: ["low", "medium", "high", "xhigh", "max"],
			effortOption: "effort",
			executor: "claude-code",
			vendor: "anthropic",
			priceList: { provider: "anthropic" },
		},
	},
	openCodeTemplate(
		"opencode-bedrock",
		"OpenCode · Amazon Bedrock",
		"amazon-bedrock",
		{
			billing: "AWS credits",
			priceList: { provider: "aws-bedrock" },
		},
	),
	openCodeTemplate("opencode-azure", "OpenCode · Azure", "azure", {
		billing: "Azure credits",
		priceList: { provider: "azure-openai", fallback: ["openai"] },
	}),
	openCodeTemplate("opencode-anthropic", "OpenCode · Anthropic", "anthropic", {
		billing: "Anthropic API",
		priceList: { provider: "anthropic" },
	}),
	openCodeTemplate("opencode-openai", "OpenCode · OpenAI", "openai", {
		billing: "OpenAI API",
		priceList: { provider: "openai", fallback: ["azure-openai"] },
	}),
	openCodeTemplate(
		"opencode-openrouter",
		"OpenCode · OpenRouter",
		"openrouter",
		{
			billing: "OpenRouter credits",
			priceList: { provider: "openrouter" },
		},
	),
	{
		key: "devin",
		label: "Devin",
		id: "acpRegistry_devin",
		provider: {
			kind: "subscription",
			enabled: true,
			billing: "Devin plan",
			efforts: [],
			executor: "devin",
			vendor: "devin",
		},
	},
	{
		key: "antigravity",
		label: "Antigravity",
		id: "antigravity",
		provider: {
			kind: "subscription",
			enabled: true,
			billing: "Google Gemini via Antigravity",
			efforts: [],
			executor: "antigravity",
			vendor: "google",
			priceList: { provider: "google", fallback: ["google-vertex"] },
		},
	},
];
