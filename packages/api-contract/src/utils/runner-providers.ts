import {
	buildModelRef,
	findCatalogEntry,
	offeredInChat,
	type ModelCatalogEntry,
	type ModelProviderId,
} from "../schemas/model-catalog";
import type { ModelCatalogConfig } from "../schemas/model-catalog-config";
import { gatewayEndpoint } from "./gateway-endpoint";
import {
	organizationRunnerPolicySchema,
	type OrganizationRunnerPolicy,
	type RunnerProviderApiKey,
	type RunnerProviders,
} from "../schemas/runner-policy";
import {
	type ApiKeyVendor,
	type RunnerProvider,
} from "../schemas/runner-providers";

import { tedixFallbackAllowed } from "./runner-provider-order";
import { effectiveProviders, modelPayer } from "./runner-provider-resolution";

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
		"providerFallback" | "tedixCredits" | "judge" | "newChatModelRef"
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
			.filter(([ref]) => kept(ref) && ref !== policy?.newChatModelRef)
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
