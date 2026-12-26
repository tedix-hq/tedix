import {
	azureDirectExecutionIdentity,
	bedrockExecutionIdentity,
	workersAiKeyExecutionIdentity,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import type {
	ApiKeyVendor,
	RunnerProvider,
} from "@tedix/api-contract/schemas/runner-providers";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import {
	effectiveProviders,
	providerKeyPlan,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import {
	azureKeyResource,
	parseAwsKeySecret,
} from "@tedix/api-contract/utils/runner-providers";
import type { DbClient } from "@tedix/db/client";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import {
	denyProviderKey,
	type KeyRefusal,
	type ProviderKeyAdmission,
} from "./provider-key-admission-result";
import {
	KEY_SECRETS_UNAVAILABLE_MESSAGE,
	keySecretValue,
	readKeySecret,
	unreadableKey,
} from "./provider-key-secrets";
import { keySpendLimitRefusal } from "./provider-key-spend-limit";
import type { ProviderTransition } from "./provider-transitions";

/**
 * The key vendor that pays each execution provider's calls. The Gemini API
 * runs as AI Gateway's `google-ai-studio` on a `google` key.
 */
const KEY_VENDORS: Readonly<Record<string, ApiKeyVendor>> = {
	"aws-bedrock": "aws-bedrock",
	"azure-openai": "azure-openai",
	anthropic: "anthropic",
	openai: "openai",
	"workers-ai": "workers-ai",
	"google-ai-studio": "google",
};

/** Vendors Tedix holds no account with: their calls need the organization's key. */
const KEY_ONLY_VENDOR_NAMES: Record<string, string> = {
	anthropic: "Anthropic",
	openai: "OpenAI",
	"google-ai-studio": "Google",
};

/**
 * The organization's own key with the vendor of this call (Settings >
 * Providers), when one is on. Every call of the organization to that vendor
 * then runs on a key, is paid by the organization (no Tedix credits) and
 * counts against that key's monthly spend limit.
 *
 * The key is picked before the call is sent, in Providers source order
 * (`providerKeyPlan`): a key that cannot be used (untested, unreadable, at its
 * spend limit) moves the call to the next key that may run the model. A call
 * pinned to one key (`pin`, the key's provider id) stays on it. When no key
 * can run it, the call stops unless the organization allowed fallback to
 * Tedix included and Tedix has an account with the vendor; it then runs on
 * Tedix's account and Tedix credits pay. Every move comes back in
 * `transitions` with the provider and payer before and after.
 *
 * - Amazon Bedrock runs in the key's own AWS account and region.
 * - Azure OpenAI runs on the key's resource, on the deployment of the same
 *   name as the model the call asks for.
 * - Anthropic, OpenAI and the Gemini API have no Tedix account: a call to
 *   them needs a key.
 * - Workers AI runs on the key's Cloudflare account, called directly (it
 *   cannot pass through Tedix's AI Gateway). Auto Router calls and models
 *   outside `@cf/` stay on Tedix's account.
 */
export async function admitProviderKey(input: {
	db: DbClient;
	masterKey: string | undefined;
	organizationId: string;
	identity: ProviderExecutionIdentity;
	now: number;
	pin?: string | null;
	/** The organization's current runner policy, when already being read. */
	runnerPolicy?: ReturnType<typeof getOrganizationRunnerPolicy>;
}): Promise<ProviderKeyAdmission> {
	const vendor = input.identity.provider;
	const keyVendor = KEY_VENDORS[vendor];
	if (!keyVendor) return { kind: "none" };
	if (
		vendor === "workers-ai" &&
		(!input.identity.requestModel.startsWith("@cf/") ||
			input.identity.transportKind === "direct-https")
	)
		return { kind: "none" };
	const keyOnlyName = KEY_ONLY_VENDOR_NAMES[vendor];
	const policy = await (input.runnerPolicy ??
		getOrganizationRunnerPolicy(input.db, input.organizationId));
	const providers = Object.fromEntries(
		orderedProviders(effectiveProviders(policy), policy?.sourceOrder),
	);
	const plan = providerKeyPlan({
		providers,
		policy,
		vendor: keyVendor,
		model: input.identity.requestModel,
		pin: input.pin,
		tedixAccount:
			!keyOnlyName &&
			!(
				(vendor === "aws-bedrock" || vendor === "azure-openai") &&
				input.identity.transportKind === "direct-https"
			),
	});
	if (plan.pinProblem)
		return denyProviderKey(
			"provider_key_unavailable",
			`This call is pinned to a key that cannot run it: ${plan.pinProblem}. An organization owner can check it on Settings > Providers.`,
		);
	if (!plan.keys.length)
		return keyOnlyName
			? denyProviderKey(
					"provider_key_unavailable",
					`${keyOnlyName} models run only on your organization's own ${keyOnlyName} key. An organization owner can add one on Settings > Providers.`,
				)
			: { kind: "none" };
	const transitions: ProviderTransition[] = [];
	let refused: KeyRefusal | null = null;
	for (const [index, found] of plan.keys.entries()) {
		const result = await admitOneKey(input, providers, found);
		if (result.kind === "key")
			return transitions.length ? { ...result, transitions } : result;
		refused ??= result;
		const next = plan.keys[index + 1];
		if (next)
			transitions.push({
				fromProvider: found.id,
				toProvider: next.id,
				fromPayer: "tenant",
				toPayer: "tenant",
				reason: result.response.code,
			});
		else if (plan.exhausted === "tedix") {
			transitions.push({
				fromProvider: found.id,
				toProvider: `tedix/${vendor}`,
				fromPayer: "tenant",
				toPayer: "tedix",
				reason: result.response.code,
			});
			return {
				kind: "none",
				transitions,
				ownKeyFallback: {
					kind: "key",
					// The default name of an own key ends in "(your key)".
					name:
						found.provider.name.replace(/\s*\(your key\)$/i, "").trim() ||
						found.id,
					reason:
						result.response.code === "provider_spend_limit_reached"
							? "spend_limit_reached"
							: "unusable",
				},
			};
		}
	}
	// Own providers only, or a pin: the call stops on the first key's reason.
	return transitions.length ? { ...refused!, transitions } : refused!;
}

/** Admit the call on one own key, or say why that key cannot run it. */
async function admitOneKey(
	input: {
		db: DbClient;
		masterKey: string | undefined;
		organizationId: string;
		identity: ProviderExecutionIdentity;
		now: number;
	},
	providers: RunnerProviders,
	found: { id: string; provider: RunnerProvider },
): Promise<Exclude<ProviderKeyAdmission, { kind: "none" }>> {
	const { provider } = found;
	const vendor = input.identity.provider;
	const key = provider.apiKey!;
	const resource =
		vendor === "aws-bedrock" || vendor === "workers-ai"
			? key.accountId
			: vendor === "azure-openai"
				? azureKeyResource(key.endpoint)
				: null;
	if (!input.masterKey)
		return denyProviderKey(
			"provider_key_unavailable",
			KEY_SECRETS_UNAVAILABLE_MESSAGE,
		);
	if (
		(vendor === "aws-bedrock" && (!resource || !key.region)) ||
		(vendor === "workers-ai" && !resource) ||
		(vendor === "azure-openai" && !resource)
	)
		return denyProviderKey(
			"provider_key_unavailable",
			`Test the ${provider.name} key on Settings > Providers before Tedix can use it.`,
		);
	const overLimit = await keySpendLimitRefusal(input, providers, found);
	if (overLimit) return overLimit;
	const value = keySecretValue(await readKeySecret(input, key));
	const unreadable = () => unreadableKey(provider);
	if (vendor === "aws-bedrock") {
		const credentials = value ? parseAwsKeySecret(value) : null;
		if (!credentials) return unreadable();
		return {
			kind: "key",
			providerKeyId: found.id,
			awsCredentials: credentials,
			identity: bedrockExecutionIdentity({
				account: resource!,
				region: key.region!,
				model: input.identity.requestModel,
				...(input.identity.transportKind === "direct-https"
					? { transportKind: "direct" }
					: {
							gatewayAccountId: input.identity.gatewayAccountId!,
							gatewayId: input.identity.gatewayId!,
							transportKind:
								input.identity.transportKind === "gateway-binding"
									? "binding"
									: "https",
						}),
			}),
		};
	}
	if (value.length < 8) return unreadable();
	return {
		kind: "key",
		providerKeyId: found.id,
		apiKey: value,
		...(vendor === "azure-openai" && provider.monthlySpendLimitUsd !== undefined
			? { requiresRate: true }
			: {}),
		identity:
			vendor === "azure-openai"
				? azureDirectExecutionIdentity(
						input.identity.requestModel,
						input.identity.apiKind === "azure-chat"
							? "azure-chat"
							: "azure-responses",
						resource!,
					)
				: vendor === "workers-ai"
					? workersAiKeyExecutionIdentity({
							account: resource!,
							model: input.identity.requestModel,
						})
					: input.identity,
	};
}
