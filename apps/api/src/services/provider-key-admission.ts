import {
	bedrockExecutionIdentity,
	gatewayExecutionIdentity,
	gatewayProviderOfRef,
	ProviderExecutionIdentitySchema,
	workersAiKeyExecutionIdentity,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import type { ApiKeyVendor } from "@tedix/api-contract/schemas/runner-policy";
import type { AuthorizeRuntimeInferenceResponse } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	azureKeyResource,
	gatewayForModelRef,
	parseAwsKeySecret,
	providerKeyFor,
} from "@tedix/api-contract/utils/runner-providers";
import type { DbClient } from "@tedix/db/client";
import {
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";

type Denied = Extract<AuthorizeRuntimeInferenceResponse, { allowed: false }>;

export type ProviderKeyAdmission =
	| { kind: "none" }
	| { kind: "denied"; response: Denied }
	| ({
			kind: "key";
			providerKeyId: string;
			identity: ProviderExecutionIdentity;
	  } & (
			| { awsCredentials: { accessKeyId: string; secretAccessKey: string } }
			| { apiKey: string; extraHeaders?: Record<string, string> }
	  ));

const deny = (code: Denied["code"], message: string): ProviderKeyAdmission => ({
	kind: "denied",
	response: { allowed: false, code, message, entitlement: null },
});

const usd = (value: number) =>
	`$${value < 1 ? value.toFixed(4).replace(/0{1,2}$/, "") : value.toFixed(2)}`;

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
 * then runs on the key, is paid by the organization (no Tedix credits) and
 * counts against the provider's monthly spend limit. A key that cannot be
 * used refuses the call instead of falling back to Tedix's account.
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
	const providers = await getOrganizationProviders(
		input.db,
		input.organizationId,
	);
	const found = providerKeyFor(providers, keyVendor);
	if (!found)
		return keyOnlyName
			? deny(
					"provider_key_unavailable",
					`${keyOnlyName} models run only on your organization's own ${keyOnlyName} key. An organization owner can add one on Settings > Providers.`,
				)
			: { kind: "none" };
	const { provider } = found;
	const key = provider.apiKey!;
	const resource =
		vendor === "aws-bedrock" || vendor === "workers-ai"
			? key.accountId
			: vendor === "azure-openai"
				? azureKeyResource(key.endpoint)
				: null;
	if (
		!input.masterKey ||
		(vendor === "aws-bedrock" && (!resource || !key.region)) ||
		(vendor === "workers-ai" && !resource) ||
		(vendor === "azure-openai" && !resource)
	)
		return deny(
			"provider_key_unavailable",
			`Test the ${provider.name} key on Settings > Providers before Tedix can use it.`,
		);
	const limit = provider.monthlySpendLimitUsd;
	if (limit !== undefined) {
		const since = providerKeySpendMonthStart(new Date(input.now));
		const spent = await sumProviderKeySpend(input.db, {
			organizationId: input.organizationId,
			provider: vendor as
				| "aws-bedrock"
				| "azure-openai"
				| "anthropic"
				| "openai"
				| "workers-ai"
				| "google-ai-studio",
			providerResource: resource ?? null,
			since,
		});
		if (spent.costUsd >= limit)
			return deny(
				"provider_spend_limit_reached",
				`${provider.name} reached its monthly spend limit of ${usd(limit)}: ${usd(spent.costUsd)} spent since ${since.slice(0, 10)}. An organization owner can raise or remove the limit on Settings > Providers.`,
			);
	}
	const secret = await getOrgSecret(
		input.db,
		input.organizationId,
		key.secretRef,
	);
	const value = secret
		? (
				await decryptSecret(
					input.masterKey,
					input.organizationId,
					secret.encryptedValue,
				)
			).trim()
		: "";
	const unreadable = () =>
		deny(
			"provider_key_unavailable",
			`The ${provider.name} key is missing or unreadable. Replace it on Settings > Providers.`,
		);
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
				gatewayAccountId: input.identity.gatewayAccountId ?? "",
				gatewayId: input.identity.gatewayId ?? "",
				transportKind:
					input.identity.transportKind === "gateway-binding"
						? "binding"
						: "https",
			}),
		};
	}
	if (value.length < 8) return unreadable();
	return {
		kind: "key",
		providerKeyId: found.id,
		apiKey: value,
		identity:
			vendor === "azure-openai"
				? ProviderExecutionIdentitySchema.parse({
						...input.identity,
						providerResource: resource,
						providerOrigin: `https://${resource}.openai.azure.com`,
					})
				: vendor === "workers-ai"
					? workersAiKeyExecutionIdentity({
							account: resource!,
							model: input.identity.requestModel,
						})
					: input.identity,
	};
}

/**
 * Read the values of a gateway's extra headers from organization secrets.
 * Null when one is missing or unreadable (the name of it comes back in
 * `missing`), so a call never leaves without a header the admin asked for.
 */
export async function resolveGatewayHeaders(
	db: DbClient,
	masterKey: string,
	organizationId: string,
	refs: Readonly<Record<string, string>>,
): Promise<
	{ ok: true; headers: Record<string, string> } | { ok: false; missing: string }
> {
	const headers: Record<string, string> = {};
	for (const [name, ref] of Object.entries(refs)) {
		const secret = await getOrgSecret(db, organizationId, ref);
		const value = secret
			? (await decryptSecret(masterKey, organizationId, secret.encryptedValue))
					.replace(/[\r\n]/g, "")
					.trim()
			: "";
		if (!value) return { ok: false, missing: name };
		headers[name] = value;
	}
	return { ok: true, headers };
}

/**
 * A chat call to the organization's own AI gateway (Settings > Providers >
 * Your gateway). The gateway must be on, list the model, and sit at the
 * address the call names; its key comes from the organization secret the
 * gateway names. The organization pays the gateway, so no Tedix credits move;
 * the call counts against the gateway's monthly spend limit. Not a gateway
 * call: `none`.
 */
export async function admitGatewayProvider(input: {
	db: DbClient;
	masterKey: string | undefined;
	organizationId: string;
	identity: ProviderExecutionIdentity;
	now: number;
}): Promise<ProviderKeyAdmission> {
	if (
		input.identity.provider !== "tenant" ||
		!gatewayProviderOfRef(input.identity.requestModel)
	)
		return { kind: "none" };
	const providers = await getOrganizationProviders(
		input.db,
		input.organizationId,
	);
	const found = gatewayForModelRef(providers, input.identity.requestModel);
	const identity = found
		? gatewayExecutionIdentity({
				ref: input.identity.requestModel,
				baseUrl: found.baseUrl,
				model: found.model,
			})
		: null;
	if (
		!found ||
		!identity ||
		identity.providerOrigin !== input.identity.providerOrigin ||
		identity.deployment !== input.identity.deployment
	)
		return deny(
			"model_route_unavailable",
			"This model's gateway is off, was changed, or no longer lists the model. An organization owner can check it on Settings > Providers.",
		);
	if (!input.masterKey)
		return deny(
			"provider_key_unavailable",
			`The ${found.provider.name} gateway key cannot be read right now.`,
		);
	const limit = found.provider.monthlySpendLimitUsd;
	if (limit !== undefined) {
		const since = providerKeySpendMonthStart(new Date(input.now));
		const spent = await sumProviderKeySpend(input.db, {
			organizationId: input.organizationId,
			provider: "tenant",
			providerResource: null,
			gatewayProviderId: found.id,
			since,
		});
		if (spent.costUsd >= limit)
			return deny(
				"provider_spend_limit_reached",
				`${found.provider.name} reached its monthly spend limit of ${usd(limit)}: ${usd(spent.costUsd)} spent since ${since.slice(0, 10)}. An organization owner can raise or remove the limit on Settings > Providers.`,
			);
	}
	const secret = await getOrgSecret(
		input.db,
		input.organizationId,
		found.secretRef,
	);
	const apiKey = secret
		? (
				await decryptSecret(
					input.masterKey,
					input.organizationId,
					secret.encryptedValue,
				)
			).trim()
		: "";
	if (apiKey.length < 8)
		return deny(
			"provider_key_unavailable",
			`The ${found.provider.name} gateway key is missing or unreadable. Replace it on Settings > Providers.`,
		);
	const extra = await resolveGatewayHeaders(
		input.db,
		input.masterKey,
		input.organizationId,
		found.headerSecretRefs,
	);
	if (!extra.ok)
		return deny(
			"provider_key_unavailable",
			`The ${found.provider.name} gateway header ${extra.missing} is missing or unreadable. Replace its secret on Settings > Providers.`,
		);
	return {
		kind: "key",
		providerKeyId: found.id,
		apiKey,
		...(Object.keys(extra.headers).length
			? { extraHeaders: extra.headers }
			: {}),
		identity,
	};
}
