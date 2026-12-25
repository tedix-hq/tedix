import type {
	ModelCatalogEntry,
	ModelPayer,
	ModelProviderId,
} from "../schemas/model-catalog";
import {
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
	type RunnerProviders,
} from "../schemas/runner-policy";
import type { ApiKeyVendor, RunnerProvider } from "../schemas/runner-providers";
import { tedixCreditsOff, tedixFallbackAllowed } from "./runner-provider-order";

/** The policy's providers; a policy that lists none inherits the platform's. */
export function effectiveProviders(
	policy: Pick<OrganizationRunnerPolicy, "providers"> | null | undefined,
): RunnerProviders {
	return policy?.providers ?? platformRunnerPolicy.providers ?? {};
}

/**
 * Who pays for a call to this model on the organization's providers, decided
 * the way admission decides it: a model of a vendor the organization has an
 * enabled own key for runs on that key, and Anthropic, OpenAI, Google and
 * gateway models run only on the organization's own key or gateway. Anything
 * else runs on Tedix's accounts.
 */
export function modelPayer(
	providers: RunnerProviders,
	entry: Pick<ModelCatalogEntry, "provider" | "modelId">,
): ModelPayer {
	switch (entry.provider) {
		case "gateway":
		case "anthropic":
		case "openai":
		case "google":
		case "local-openai":
			return "tenant";
		case "azure-openai":
		case "aws-bedrock":
			return providerKeyFor(providers, entry.provider, entry.modelId)
				? "tenant"
				: "tedix";
		case "workers-ai":
			return entry.modelId.startsWith("@cf/") &&
				providerKeyFor(providers, "workers-ai", entry.modelId)
				? "tenant"
				: "tedix";
		default:
			return "tedix";
	}
}

/** Fixed chat providers with a kernel adapter for background calls. */
export function servesBackgroundModel(
	policy: OrganizationRunnerPolicy | undefined,
	provider: ModelProviderId,
): boolean {
	const providers = effectiveProviders(policy);
	if (provider === "gateway")
		return Object.values(providers).some(
			(source) => source.enabled && source.kind === "gateway" && source.gateway,
		);
	if (!enabledChatProviders(providers).has(provider)) return false;
	switch (provider) {
		case "openai":
		case "anthropic":
		case "google":
			return Boolean(providerKeyFor(providers, provider));
		case "azure-openai":
		case "aws-bedrock":
		case "workers-ai":
			return (
				!tedixCreditsOff(policy) || Boolean(providerKeyFor(providers, provider))
			);
		default:
			return false;
	}
}

/**
 * A provider by instance id ("codex", "opencode/azure"). An OpenCode
 * namespace alone ("azure") and a direct runner id ("claude-code") also find
 * their provider.
 */
export function providerFor(
	providers: RunnerProviders,
	id: string | null | undefined,
): { id: string; provider: RunnerProvider } | null {
	if (!id) return null;
	for (const key of [id, `opencode/${id}`]) {
		const provider = providers[key];
		if (provider) return { id: key, provider };
	}
	const entry = Object.entries(providers).find(([, p]) => p.executor === id);
	return entry ? { id: entry[0], provider: entry[1] } : null;
}

/**
 * The provider that serves a route's model, with the model slug the provider
 * lists it under. A T3 model starts with its provider instance
 * ("opencode/azure/gpt-6.2-sol"); the longest listed instance wins. A direct
 * runner's model is already the slug.
 */
export function routeProvider(
	providers: RunnerProviders,
	route: { tool: string; model: string | null },
): { id: string; provider: RunnerProvider; slug: string | null } | null {
	if (route.tool !== "t3") {
		// A coding route on an own key or gateway names it:
		// key/aws-bedrock/<model>, gateway/<name>/<model>.
		const key = /^((?:key|gateway)\/[a-z0-9-]+)\/(.+)$/.exec(route.model ?? "");
		const keyProvider = key && providers[key[1]!];
		if (key && keyProvider)
			return { id: key[1]!, provider: keyProvider, slug: key[2]! };
		const found = providerFor(providers, route.tool);
		return found && { ...found, slug: route.model };
	}
	if (!route.model) return null;
	let best: { id: string; provider: RunnerProvider; slug: string } | null =
		null;
	for (const [id, provider] of Object.entries(providers)) {
		if (
			route.model.startsWith(`${id}/`) &&
			route.model.length > id.length + 1 &&
			(!best || id.length > best.id.length)
		)
			best = { id, provider, slug: route.model.slice(id.length + 1) };
	}
	return best;
}

/**
 * The provider whose credit pool pays for this one: its own, else the enabled
 * pool of the AWS account an own Bedrock key belongs to. The balance of a
 * disabled provider is no longer refreshed, so its pool is not shared.
 */
function providerCreditPoolId(providers: RunnerProviders, id: string) {
	const provider = providers[id];
	if (provider?.creditPool) return id;
	const key = provider?.apiKey;
	if (key?.vendor !== "aws-bedrock" || !key.accountId) return undefined;
	return Object.entries(providers).find(
		([, other]) =>
			other.enabled && other.creditPool?.awsAccountId === key.accountId,
	)?.[0];
}

/** The provider whose credit pool funds a route on a direct or T3 runner. */
export function routeCreditPoolId(
	providers: RunnerProviders,
	route: {
		tool: string | null;
		model: string | null;
		provider?: string | null;
	},
) {
	if (!route.tool) return undefined;
	const namespaced =
		route.tool === "opencode" && route.model
			? routeProvider(providers, {
					tool: "t3",
					model: `opencode/${route.model}`,
				})
			: null;
	if (namespaced?.id.includes("/"))
		return providerCreditPoolId(providers, namespaced.id);
	const resolved = routeProvider(providers, {
		tool: route.tool,
		model: route.model,
	});
	if (resolved?.id.includes("/"))
		return providerCreditPoolId(providers, resolved.id);
	// Settled T3 attempts can carry the full namespace beside a bare model.
	const key = route.provider;
	const pool =
		key && Object.hasOwn(providers, key)
			? providerCreditPoolId(providers, key)
			: undefined;
	return (
		pool ??
		(resolved ? providerCreditPoolId(providers, resolved.id) : undefined)
	);
}

const escapeRegExp = (text: string) =>
	text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * What the model is good at: its own line, else its family's line on the
 * provider. A family key matches as a whole word of the id, so
 * "opus" reads "claude-opus-5-5" and "us.anthropic.claude-opus-5-5".
 */
export function modelGoodAt(provider: RunnerProvider, slug: string) {
	const own = provider.models[slug]?.goodAt;
	if (own) return own;
	for (const [family, line] of Object.entries(provider.families ?? {}))
		if (
			new RegExp(`(^|[^a-z0-9])${escapeRegExp(family)}([^a-z0-9]|$)`).test(slug)
		)
			return line;
}

/**
 * Whether Clef may be offered this route. A disabled provider and a hidden
 * model are never offered; a model the policy does not list still is. A route
 * whose effort the provider no longer lists (when it lists any) is not offered.
 */
export function routeOffered(
	providers: RunnerProviders,
	route: { tool: string; model: string | null; effort?: string | null },
) {
	const match = routeProvider(providers, route);
	if (!match) return true;
	if (!match.provider.enabled) return false;
	const { efforts } = match.provider;
	if (
		route.effort &&
		efforts.length > 0 &&
		["low", "medium", "high", "xhigh", "max"].includes(route.effort) &&
		!efforts.includes(route.effort as (typeof efforts)[number])
	)
		return false;
	return !(match.slug && match.provider.models[match.slug]?.hidden);
}

/** The good-at line for a T3 route, or undefined for an unlisted model. */
export function routeGoodAt(
	providers: RunnerProviders,
	route: { tool: string; model: string | null },
) {
	const match = routeProvider(providers, route);
	return match?.slug ? modelGoodAt(match.provider, match.slug) : undefined;
}

/**
 * Price lists to try for a run, first choice first. `provider` is the name
 * the run reported ("codex", "azure", "opencode"); `model` may carry an
 * OpenCode namespace ("azure/gpt-6.2"). A provider with no price list gets
 * only its own name.
 */
export function priceListCandidates(
	providers: RunnerProviders,
	provider: string,
	model?: string | null,
) {
	const name = provider.trim();
	const rawModel = (model ?? "").trim();
	const bare = rawModel.startsWith("opencode/")
		? rawModel.slice("opencode/".length)
		: rawModel;
	const namespace = bare.includes("/")
		? bare.slice(0, bare.indexOf("/"))
		: null;
	// An OpenCode run is priced by the namespace of its model when listed.
	const found =
		(name === "opencode" &&
			namespace &&
			providerFor(providers, `opencode/${namespace}`)) ||
		providerFor(providers, name) ||
		(() => {
			const entry = Object.entries(providers).find(
				([, p]) => p.priceList?.provider === name,
			);
			return entry ? { id: entry[0], provider: entry[1] } : null;
		})();
	const list = found?.provider.priceList;
	return [
		...new Set(
			[name, list?.provider, ...(list?.fallback ?? [])].filter(
				(id): id is string => Boolean(id),
			),
		),
	];
}

/** The account that owns a provider's price list, when the policy names one. */
export function priceListAccount(
	providers: RunnerProviders,
	priceListProvider: string,
) {
	return Object.values(providers).find(
		(p) => p.priceList?.provider === priceListProvider && p.priceList.account,
	)?.priceList?.account;
}

/** Chat model providers the enabled providers serve: what chat may call. */
export function enabledChatProviders(
	providers: RunnerProviders,
): ReadonlySet<ModelProviderId> {
	return new Set(
		Object.values(providers).flatMap((provider) =>
			provider.enabled ? (provider.chatProviders ?? []) : [],
		),
	);
}

/**
 * The enabled keys of a vendor that may run this model, first choice first.
 * `providers` must be in Providers source order (`orderedProviders`). Keys
 * that list the model come first, then keys that do not list it. A key that
 * hides the model comes last: it still runs the model for tedis already
 * pinned to it, but never ahead of a key that offers it.
 */
export function providerKeyCandidates(
	providers: RunnerProviders,
	vendor: ApiKeyVendor,
	model?: string,
): Array<{ id: string; provider: RunnerProvider }> {
	const keys = Object.entries(providers)
		.filter(
			([, provider]) =>
				provider.enabled &&
				provider.kind === "api_key" &&
				provider.apiKey?.vendor === vendor,
		)
		.map(([id, provider]) => ({ id, provider }));
	if (!model) return keys;
	const rank = ({ provider }: { provider: RunnerProvider }) =>
		provider.models[model]?.hidden
			? 2
			: Object.hasOwn(provider.models, model)
				? 0
				: 1;
	// Array sort is stable, so source order holds within each rank.
	return keys.sort((a, b) => rank(a) - rank(b));
}

/** The first key `providerKeyCandidates` gives. */
export function providerKeyFor(
	providers: RunnerProviders,
	vendor: ApiKeyVendor,
	model?: string,
): { id: string; provider: RunnerProvider } | null {
	return providerKeyCandidates(providers, vendor, model)[0] ?? null;
}

/**
 * How admission picks the key for one call, before it is sent.
 *
 * - Without a pin, the keys of `providerKeyCandidates` are tried in order.
 * - A pin (`providerKeyId`) keeps the call on that one key; it never moves.
 * - When every key fails, the call stops unless the organization allowed
 *   fallback to Tedix included and Tedix has an account with the vendor;
 *   then it runs on Tedix's account (`exhausted: "tedix"`).
 */
export function providerKeyPlan(input: {
	providers: RunnerProviders;
	policy?: Pick<
		OrganizationRunnerPolicy,
		"providerFallback" | "tedixCredits"
	> | null;
	vendor: ApiKeyVendor;
	model: string;
	pin?: string | null;
	/** Whether Tedix runs this vendor's calls on an account of its own. */
	tedixAccount: boolean;
}): {
	keys: Array<{ id: string; provider: RunnerProvider }>;
	exhausted: "stop" | "tedix";
	pinProblem?: string;
} {
	if (input.pin) {
		const provider = input.providers[input.pin];
		const usable =
			provider?.enabled &&
			provider.kind === "api_key" &&
			provider.apiKey?.vendor === input.vendor;
		return usable
			? { keys: [{ id: input.pin, provider }], exhausted: "stop" }
			: {
					keys: [],
					exhausted: "stop",
					pinProblem: provider
						? `${provider.name} is off or is not a ${input.vendor} key`
						: `${input.pin} is not one of the organization's keys`,
				};
	}
	return {
		keys: providerKeyCandidates(input.providers, input.vendor, input.model),
		exhausted:
			input.tedixAccount && tedixFallbackAllowed(input.policy)
				? "tedix"
				: "stop",
	};
}
