import {
	buildModelRef,
	findCatalogEntry,
	offeredInChat,
	type ModelCatalogEntry,
	type ModelPayer,
	type ModelProviderId,
} from "../schemas/model-catalog";
import type { ModelCatalogConfig } from "../schemas/model-catalog-config";
import { gatewayEndpoint } from "./gateway-endpoint";
import {
	organizationRunnerPolicySchema,
	platformRunnerPolicy,
	type OrganizationRunnerPolicy,
	type RunnerProviderApiKey,
	type RunnerProviders,
} from "../schemas/runner-policy";
import {
	type ApiKeyVendor,
	type RunnerProvider,
} from "../schemas/runner-providers";

/** Whether the organization switched Tedix credits off: Tedix then runs no AI it bills. */
export function tedixCreditsOff(
	policy: Pick<OrganizationRunnerPolicy, "tedixCredits"> | null | undefined,
): boolean {
	return policy?.tedixCredits === "off";
}

/**
 * The providers in the order sources are tried: those `sourceOrder` names
 * first, in its order, then the rest as listed. Unknown ids are skipped.
 */
export function orderedProviders(
	providers: RunnerProviders,
	sourceOrder: readonly string[] | undefined,
): Array<[string, RunnerProvider]> {
	const named = (sourceOrder ?? []).flatMap((id) => {
		const provider = providers[id];
		return provider ? [[id, provider] as [string, RunnerProvider]] : [];
	});
	const seen = new Set(named.map(([id]) => id));
	return [
		...named,
		...Object.entries(providers).filter(([id]) => !seen.has(id)),
	];
}

/**
 * The policy with every listed provider named in `sourceOrder`, in the order
 * `orderedProviders` gives. Stored policy JSON does not keep key order
 * (Postgres jsonb sorts keys), so a save writes the order out explicitly.
 */
export function withExplicitSourceOrder<
	T extends Pick<OrganizationRunnerPolicy, "providers" | "sourceOrder">,
>(policy: T): T {
	if (!policy.providers) return policy;
	const sourceOrder = orderedProviders(policy.providers, policy.sourceOrder)
		.map(([id]) => id)
		.slice(0, 64);
	return { ...policy, sourceOrder };
}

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

/** Resolve an explicit credit-funded route namespace on a direct or T3 runner. */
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
		return namespaced.provider.creditPool ? namespaced.id : undefined;
	const resolved = routeProvider(providers, {
		tool: route.tool,
		model: route.model,
	});
	if (resolved?.id.includes("/"))
		return resolved.provider.creditPool ? resolved.id : undefined;
	// Settled T3 attempts can carry the full namespace beside a bare model.
	const key = route.provider;
	if (key && Object.hasOwn(providers, key) && providers[key]?.creditPool)
		return key;
	return resolved?.provider.creditPool ? resolved.id : undefined;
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
 * The platform chat catalog as one organization's providers allow it. A model
 * whose provider no enabled provider serves is removed, so it can neither be
 * offered nor run. A model a serving provider lists as hidden stays runnable
 * for tedis already pinned to it but is not offered for a new choice.
 * Models the organization's own keys and gateways list are added after the
 * platform's. Fallback steps and defaults that name a removed model are dropped.
 */
export function organizationModelCatalog(
	catalog: ModelCatalogConfig,
	providers: RunnerProviders,
	policy?: Pick<
		OrganizationRunnerPolicy,
		"providerFallback" | "tedixCredits" | "judge"
	>,
): ModelCatalogConfig {
	const serving = Object.values(providers).filter(
		(provider) => provider.enabled && provider.chatProviders?.length,
	);
	const entries = [
		...catalog.entries.flatMap((entry) => {
			const servers = serving.filter((provider) =>
				provider.chatProviders?.includes(entry.provider),
			);
			if (!servers.length) return [];
			return servers.some((provider) => provider.models[entry.modelId]?.hidden)
				? [{ ...entry, hidden: true }]
				: [entry];
		}),
	];
	const room = () => Math.max(0, CHAT_CATALOG_ENTRIES_MAX - entries.length);
	entries.push(...gatewayCatalogEntries(providers).slice(0, room()));
	entries.push(...keyCatalogEntries(providers, entries).slice(0, room()));
	for (const [index, entry] of entries.entries())
		entries[index] = { ...entry, payer: modelPayer(providers, entry) };
	const kept = (ref: string) => Boolean(findCatalogEntry(ref, entries));
	const ladder = Object.fromEntries(
		Object.entries(catalog.fallback.ladder)
			.filter(([ref]) => kept(ref))
			.map(([ref, next]) => [ref, next.filter(kept)]),
	);
	const defaults = Object.fromEntries(
		Object.entries(catalog.defaults ?? {}).filter(([key, ref]) => {
			const entry = ref ? findCatalogEntry(ref, entries) : undefined;
			return entry && (key !== "personChatModelRef" || offeredInChat(entry));
		}),
	);
	return {
		...catalog,
		entries,
		fallback: { ...catalog.fallback, ladder },
		...(policy?.judge ? { judge: policy.judge } : {}),
		providerFallback: tedixFallbackAllowed(policy)
			? "tedix_included"
			: "own_only",
		...(catalog.defaults ? { defaults } : {}),
	};
}

/**
 * Whether an own provider may fall back to a model Tedix pays for. Off by
 * default, and never while Tedix credits are off.
 */
export function tedixFallbackAllowed(
	policy:
		| Pick<OrganizationRunnerPolicy, "providerFallback" | "tedixCredits">
		| null
		| undefined,
): boolean {
	return (
		policy?.providerFallback === "tedix_included" && !tedixCreditsOff(policy)
	);
}

/** Provider ids of an organization's own gateways: `gateway/<name>`. */
const GATEWAY_PROVIDER_ID = /^gateway\/([a-z0-9][a-z0-9-]{0,39})$/;

/** The provider id a new gateway is saved under, from the name the admin gave it. */
export function gatewayProviderId(name: string): string | null {
	const slug = name
		.trim()
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 40)
		.replace(/-+$/, "");
	return slug ? `gateway/${slug}` : null;
}

/** Most models one key or gateway may add to chat. */
const PROVIDER_CHAT_MODELS_MAX = 40;

/** Most entries an organization's chat catalog holds in all. */
const CHAT_CATALOG_ENTRIES_MAX = 256;

/** A provider's models with turned-on ones first, so hidden ones never push them past the chat limit. */
function chatModelsFirst(
	models: RunnerProvider["models"],
): [string, RunnerProvider["models"][string]][] {
	return Object.entries(models).sort(
		([, a], [, b]) => Number(Boolean(a.hidden)) - Number(Boolean(b.hidden)),
	);
}

/**
 * Chat catalog entries for models an enabled own key lists that the catalog
 * does not have yet, as `<vendor>/<model id>`: for example
 * `aws-bedrock/us.amazon.nova-micro-v1:0` on an Amazon Bedrock key. Calls to
 * them run on the key like any other model of its vendor. A hidden model stays
 * runnable for tedis pinned to it.
 */
function keyCatalogEntries(
	providers: RunnerProviders,
	existing: readonly ModelCatalogEntry[],
): ModelCatalogEntry[] {
	const refs = new Set(existing.map((entry) => entry.ref));
	return Object.values(providers).flatMap((provider) => {
		const vendor = provider.chatProviders?.[0];
		if (
			!provider.enabled ||
			provider.kind !== "api_key" ||
			provider.chatProviders?.length !== 1 ||
			!vendor ||
			vendor === "gateway" ||
			vendor === "cloudflare"
		)
			return [];
		return chatModelsFirst(provider.models)
			.filter(([model]) => !refs.has(buildModelRef(vendor, model)))
			.slice(0, PROVIDER_CHAT_MODELS_MAX)
			.map(([model, settings]): ModelCatalogEntry => {
				const ref = buildModelRef(vendor, model);
				refs.add(ref);
				return {
					ref,
					provider: vendor,
					modelId: model,
					label: (settings.name ?? `${model} (${provider.name})`).slice(0, 200),
					reasoning: false,
					tier: "balanced",
					imageInput: "unknown",
					governance: {
						weightAccess: "mixed",
						residencyControl: "customer-provider",
						routingMode: "fixed",
					},
					lifecycle: "active",
					...(settings.hidden ? { hidden: true } : {}),
				};
			});
	});
}

/**
 * Chat catalog entries for the organization's enabled gateways: one per
 * model the admin listed on the gateway, as `gateway/<name>/<model id>`.
 * A hidden model stays runnable for tedis pinned to it.
 */
export function gatewayCatalogEntries(
	providers: RunnerProviders,
): ModelCatalogEntry[] {
	return Object.entries(providers).flatMap(([id, provider]) => {
		if (
			!provider.enabled ||
			provider.kind !== "gateway" ||
			!provider.gateway ||
			!GATEWAY_PROVIDER_ID.test(id)
		)
			return [];
		const { baseUrl } = gatewayEndpoint(provider.gateway);
		return chatModelsFirst(provider.models)
			.slice(0, PROVIDER_CHAT_MODELS_MAX)
			.map(([model, settings]): ModelCatalogEntry => ({
				ref: `${id}/${model}`,
				provider: "gateway",
				modelId: `${id.slice("gateway/".length)}/${model}`,
				label: (settings.name ?? `${model} (${provider.name})`).slice(0, 200),
				reasoning: false,
				tier: "balanced",
				imageInput: "unknown",
				governance: {
					weightAccess: "mixed",
					residencyControl: "customer-provider",
					routingMode: "fixed",
				},
				lifecycle: "active",
				...(settings.hidden ? { hidden: true } : {}),
				gatewayBaseUrl: baseUrl,
				...(settings.limit?.context !== undefined
					? { contextTokens: Math.min(settings.limit.context, 100_000_000) }
					: {}),
				...(settings.limit?.output !== undefined
					? { maxOutputTokens: Math.min(settings.limit.output, 128_000) }
					: {}),
			}));
	});
}

/**
 * The enabled gateway provider a `gateway/<name>/<model>` ref runs on, with
 * the model id the gateway knows it by. Null when the gateway is off, gone,
 * or does not list the model.
 */
export function gatewayForModelRef(
	providers: RunnerProviders,
	ref: string,
): {
	id: string;
	provider: RunnerProvider;
	gateway: NonNullable<RunnerProvider["gateway"]>;
	model: string;
	baseUrl: string;
	secretRef: string;
	headerSecretRefs: Record<string, string>;
} | null {
	const match = /^(gateway\/[^/]+)\/(.+)$/.exec(ref);
	if (!match || !GATEWAY_PROVIDER_ID.test(match[1]!)) return null;
	const id = match[1]!;
	const model = match[2]!;
	const provider = providers[id];
	if (
		!provider?.enabled ||
		provider.kind !== "gateway" ||
		!provider.gateway ||
		!Object.hasOwn(provider.models, model)
	)
		return null;
	return {
		id,
		provider,
		gateway: provider.gateway,
		model,
		...gatewayEndpoint(provider.gateway),
	};
}

/** Chat model providers a narrowed catalog can call. */
export function catalogProviders(
	catalog: { entries: readonly ModelCatalogEntry[] } | null | undefined,
): ReadonlySet<ModelProviderId> {
	return new Set((catalog?.entries ?? []).map((entry) => entry.provider));
}

/** The vendor prefix of a key instance id and the id of the original vendor key. */
export const providerKeyId = (vendor: ApiKeyVendor) => `key/${vendor}`;

/** The organization secret that holds a newly created key instance. */
export const providerKeyInstanceSecretName = (instance: string) =>
	`PROVIDER_${instance.replaceAll("-", "").toUpperCase()}_KEY`;

/**
 * Whether `provider` is a key instance as the dialog creates it: its id ends
 * in a UUID and its secret is the one named for that same UUID.
 */
export function isOwnKeyInstance(id: string, provider: RunnerProvider) {
	if (
		provider.kind !== "api_key" ||
		!provider.apiKey ||
		provider.useForCodingWork
	)
		return false;
	const prefix = `${providerKeyId(provider.apiKey.vendor)}-`;
	const instance = id.slice(prefix.length);
	return (
		id.startsWith(prefix) &&
		/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(instance) &&
		provider.apiKey.secretRef === providerKeyInstanceSecretName(instance)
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

/** Vendors that offer model listing for a saved own key. */
export function canListProviderKeyModels(vendor: ApiKeyVendor | undefined) {
	return (
		vendor === "anthropic" ||
		vendor === "openai" ||
		vendor === "google" ||
		vendor === "aws-bedrock"
	);
}

/** Vendors whose own key a coding agent on a runner can use. */
const CODING_KEY_VENDORS = [
	"aws-bedrock",
	"anthropic",
	"openai",
	"google",
	"azure-openai",
] as const;
type CodingKeyVendor = (typeof CODING_KEY_VENDORS)[number];
export type CodingRelayVendor = Exclude<CodingKeyVendor, "aws-bedrock">;

export function isCodingKeyVendor(
	vendor: ApiKeyVendor,
): vendor is CodingKeyVendor {
	return CODING_KEY_VENDORS.some((supported) => supported === vendor);
}

/**
 * The own-key provider a coding route runs on, from a route model written as
 * `<provider id>/<model>`: `key/aws-bedrock/us.amazon.nova-micro-v1:0`. The
 * provider must be an enabled key that lists the model and is not hidden.
 * Null for any other route model; `problem` when it names a key that cannot run it.
 */
export function ownKeyCodingRoute(
	providers: RunnerProviders,
	model: string | null | undefined,
):
	| ({
			providerId: string;
			provider: RunnerProvider;
			model: string;
	  } & (
			| { vendor: "aws-bedrock"; region: string; accountId: string }
			| { vendor: "azure-openai"; resource: string }
			| { vendor: Exclude<CodingRelayVendor, "azure-openai"> }
	  ))
	| { problem: string }
	| null {
	const match = /^(key\/[a-z0-9-]+)\/(.+)$/.exec(model ?? "");
	if (!match) return null;
	const providerId = match[1]!;
	const slug = match[2]!;
	const provider = providers[providerId];
	const key = provider?.kind === "api_key" ? provider.apiKey : undefined;
	if (!provider || !key)
		return { problem: `${providerId} is not one of the organization's keys` };
	if (!provider.enabled) return { problem: `${provider.name} is turned off` };
	if (!isCodingKeyVendor(key.vendor))
		return {
			problem: `Coding agents cannot run on a ${provider.name} key yet`,
		};
	if (!Object.hasOwn(provider.models, slug) || provider.models[slug]?.hidden)
		return { problem: `${provider.name} does not list ${slug}` };
	const route = { providerId, provider, model: slug };
	if (key.vendor === "azure-openai") {
		// The model is the name of a deployment on the key's resource.
		const resource = azureKeyResource(key.endpoint);
		return resource
			? { ...route, vendor: key.vendor, resource }
			: {
					problem: `Test the ${provider.name} key on Settings > Providers first`,
				};
	}
	if (key.vendor !== "aws-bedrock") return { ...route, vendor: key.vendor };
	if (!key.region || !key.accountId)
		return {
			problem: `Test the ${provider.name} key on Settings > Providers first`,
		};
	return {
		...route,
		vendor: key.vendor,
		region: key.region,
		accountId: key.accountId,
	};
}

/**
 * The organization's own gateway a coding route runs on, from a route model
 * written as `<provider id>/<model>`: `gateway/acme/openai/gpt-6-mini`. The
 * gateway must be enabled and list the model, not hidden. Null for any other
 * route model; `problem` when it names a gateway that cannot run it.
 */
export function gatewayCodingRoute(
	providers: RunnerProviders,
	model: string | null | undefined,
):
	| {
			providerId: string;
			provider: RunnerProvider;
			model: string;
			baseUrl: string;
			secretRef: string;
			headerSecretRefs: Record<string, string>;
	  }
	| { problem: string }
	| null {
	const match = /^(gateway\/[^/]+)\/(.+)$/.exec(model ?? "");
	if (!match) return null;
	const providerId = match[1]!;
	const slug = match[2]!;
	const provider = providers[providerId];
	if (
		!provider ||
		provider.kind !== "gateway" ||
		!provider.gateway ||
		!GATEWAY_PROVIDER_ID.test(providerId)
	)
		return {
			problem: `${providerId} is not one of the organization's gateways`,
		};
	if (!provider.enabled) return { problem: `${provider.name} is turned off` };
	if (!Object.hasOwn(provider.models, slug) || provider.models[slug]?.hidden)
		return { problem: `${provider.name} does not list ${slug}` };
	return {
		providerId,
		provider,
		model: slug,
		...gatewayEndpoint(provider.gateway),
	};
}

/** The lowercased resource name of an Azure OpenAI key's endpoint. */
export function azureKeyResource(endpoint: string | undefined) {
	return /^https:\/\/([a-z0-9-]+)\.openai\.azure\.com\/?$/i
		.exec(endpoint ?? "")?.[1]
		?.toLowerCase();
}

/** An AWS key secret is `ACCESS_KEY_ID:SECRET_ACCESS_KEY`. */
export function parseAwsKeySecret(value: string) {
	const separator = value.indexOf(":");
	const accessKeyId = value.slice(0, separator).trim();
	const secretAccessKey = value.slice(separator + 1).trim();
	if (
		separator < 1 ||
		!/^[A-Z0-9]{16,128}$/.test(accessKeyId) ||
		secretAccessKey.length < 16
	)
		return null;
	return { accessKeyId, secretAccessKey };
}

/** Change a copy of the policy's providers and check the result. */
export function withProviders(
	policy: OrganizationRunnerPolicy,
	change: (providers: RunnerProviders) => void,
): OrganizationRunnerPolicy {
	const next: OrganizationRunnerPolicy = structuredClone(policy);
	const providers = structuredClone(effectiveProviders(policy));
	change(providers);
	next.providers = providers;
	return organizationRunnerPolicySchema.parse(next);
}

/** The chat model providers an organization's own key serves. */
const KEY_CHAT_PROVIDERS: Partial<Record<ApiKeyVendor, ModelProviderId[]>> = {
	"aws-bedrock": ["aws-bedrock"],
	"azure-openai": ["azure-openai"],
	anthropic: ["anthropic"],
	openai: ["openai"],
	"workers-ai": ["workers-ai"],
	google: ["google"],
};

/** Save a named key instance, keeping its settings and models on rotation. */
export function setProviderKey(
	policy: OrganizationRunnerPolicy,
	input: {
		id: string;
		name: string;
		apiKey: RunnerProviderApiKey;
		enabled: boolean;
	},
): OrganizationRunnerPolicy {
	return withProviders(policy, (providers) => {
		const existing = providers[input.id];
		if (existing && existing.apiKey?.vendor !== input.apiKey.vendor)
			throw new Error("That provider has a different vendor.");
		providers[input.id] = {
			kind: "api_key",
			billing: "Your own key: the vendor bills you, Tedix adds no fee",
			chatProviders: KEY_CHAT_PROVIDERS[input.apiKey.vendor],
			efforts: [],
			models: {},
			...existing,
			name: input.name,
			apiKey: input.apiKey,
			enabled: input.enabled,
		};
	});
}

/** Add a model id to a provider, keeping one it already lists. */
export function addCustomModel(
	policy: OrganizationRunnerPolicy,
	providerId: string,
	slug: string,
) {
	const id = slug.trim();
	if (!id || /\s/.test(id)) throw new Error("A model id has no spaces.");
	return withProviders(policy, (providers) => {
		const provider = providers[providerId];
		if (provider && !provider.models[id]) provider.models[id] = {};
	});
}
