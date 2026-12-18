import {
	azureDirectExecutionIdentity,
	bedrockExecutionIdentity,
	gatewayExecutionIdentity,
	gatewayProviderOfRef,
	workersAiKeyExecutionIdentity,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { formatSpendUsd as usd } from "./format-spend-usd";
import type { ModelPayer } from "@tedix/api-contract/schemas/model-catalog";
import type { RunnerProviders } from "@tedix/api-contract/schemas/runner-policy";
import type {
	ApiKeyVendor,
	RunnerProvider,
} from "@tedix/api-contract/schemas/runner-providers";
import type { AuthorizeRuntimeInferenceResponse } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
	azureKeyResource,
	gatewayForModelRef,
	parseAwsKeySecret,
} from "@tedix/api-contract/utils/runner-providers";
import {
	effectiveProviders,
	providerKeyPlan,
} from "@tedix/api-contract/utils/runner-provider-resolution";
import { orderedProviders } from "@tedix/api-contract/utils/runner-provider-order";
import type { DbClient } from "@tedix/db/client";
import {
	providerKeySpendAttribution,
	providerKeySpendMonthStart,
	sumProviderKeySpend,
} from "@tedix/db/queries/billing/provider-key-spend";
import { insertAuditEvent } from "@tedix/db/queries/audit";
import { getOrgSecret } from "@tedix/db/queries/organization-secrets";
import {
	getOrganizationProviders,
	getOrganizationRunnerPolicy,
} from "@tedix/db/queries/runner-policy";
import { decryptSecret } from "@tedix/db/utils/secrets-encryption";
import { safeExceptionTopology } from "../lib/safe-log-metadata";

type Denied = Extract<AuthorizeRuntimeInferenceResponse, { allowed: false }>;

/**
 * One move of a call from the provider admission tried to the next one:
 * between the organization's own keys, or from an own key to Tedix's account.
 */
export type ProviderTransition = {
	fromProvider: string;
	toProvider: string;
	fromPayer: ModelPayer;
	toPayer: ModelPayer;
	/** The admission refusal, or `provider_failed` when the sent call failed. */
	reason: Denied["code"] | "provider_failed";
};

export type ProviderKeyAdmission =
	| { kind: "none"; transitions?: ProviderTransition[] }
	| { kind: "denied"; response: Denied; transitions?: ProviderTransition[] }
	| ({
			kind: "key";
			providerKeyId: string;
			identity: ProviderExecutionIdentity;
			requiresRate?: boolean;
			transitions?: ProviderTransition[];
	  } & (
			| { awsCredentials: { accessKeyId: string; secretAccessKey: string } }
			| { apiKey: string; extraHeaders?: Record<string, string> }
	  ));

type KeyRefusal = Extract<ProviderKeyAdmission, { kind: "denied" }>;

const deny = (code: Denied["code"], message: string): KeyRefusal => ({
	kind: "denied",
	response: { allowed: false, code, message, entitlement: null },
});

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
	const policy = await getOrganizationRunnerPolicy(
		input.db,
		input.organizationId,
	);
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
		return deny(
			"provider_key_unavailable",
			`This call is pinned to a key that cannot run it: ${plan.pinProblem}. An organization owner can check it on Settings > Providers.`,
		);
	if (!plan.keys.length)
		return keyOnlyName
			? deny(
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
			return { kind: "none", transitions };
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
		return deny("provider_key_unavailable", KEY_SECRETS_UNAVAILABLE_MESSAGE);
	if (
		(vendor === "aws-bedrock" && (!resource || !key.region)) ||
		(vendor === "workers-ai" && !resource) ||
		(vendor === "azure-openai" && !resource)
	)
		return deny(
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

/** Why an own key may not pay another call this month, or null. */
export async function keySpendLimitRefusal(
	input: { db: DbClient; organizationId: string; now: number },
	providers: RunnerProviders,
	found: { id: string; provider: RunnerProvider },
): Promise<KeyRefusal | null> {
	const { provider } = found;
	const limit = provider.monthlySpendLimitUsd;
	if (limit === undefined) return null;
	const since = providerKeySpendMonthStart(new Date(input.now));
	const spent = await sumProviderKeySpend(input.db, {
		organizationId: input.organizationId,
		...providerKeySpendAttribution(providers, found.id, provider.apiKey!),
		since,
	});
	return spent.costUsd >= limit
		? deny(
				"provider_spend_limit_reached",
				`${provider.name} reached its monthly spend limit of ${usd(limit)}: ${usd(spent.costUsd)} spent since ${since.slice(0, 10)}. An organization owner can raise or remove the limit on Settings > Providers.`,
			)
		: null;
}

/**
 * An own key's or gateway's saved secret, trimmed. `no_master_key` means this
 * server cannot decrypt any saved secret: a Tedix setup fault, not the
 * organization's key. `missing` means the secret is absent or empty.
 */
export type KeySecret =
	| { kind: "value"; value: string }
	| { kind: "missing" }
	| { kind: "no_master_key" };

export async function readKeySecret(
	input: {
		db: DbClient;
		masterKey: string | undefined;
		organizationId: string;
	},
	key: { secretRef: string },
): Promise<KeySecret> {
	if (!input.masterKey) return { kind: "no_master_key" };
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
	return value ? { kind: "value", value } : { kind: "missing" };
}

/** The secret's value, or empty when it cannot be used for any reason. */
export const keySecretValue = (secret: KeySecret) =>
	secret.kind === "value" ? secret.value : "";

export const unreadableKeyMessage = (name: string) =>
	`The ${name} key is missing or unreadable. Replace it on Settings > Providers.`;

/** For `no_master_key`: the server, not the saved key, is at fault. */
export const KEY_SECRETS_UNAVAILABLE_MESSAGE =
	"Tedix cannot read saved keys right now because of a problem on Tedix's side. Your saved key is unchanged; try again later.";

export const unreadableKey = (provider: Pick<RunnerProvider, "name">) =>
	deny("provider_key_unavailable", unreadableKeyMessage(provider.name));

/**
 * Write one audit row per provider move of a call, with the provider and
 * payer before and after. The row id derives from the call's idempotency
 * key, so a retried admission does not write the move twice.
 */
export async function recordProviderTransitions(
	db: DbClient,
	input: {
		organizationId: string;
		idempotencyKey: string;
		model: string;
		transitions: readonly ProviderTransition[];
	},
) {
	for (const [index, step] of input.transitions.entries()) {
		const digest = await crypto.subtle.digest(
			"SHA-256",
			new TextEncoder().encode(
				`${input.organizationId}\n${input.idempotencyKey}\n${index}`,
			),
		);
		await insertAuditEvent(db, {
			id: `provider-transition:${[...new Uint8Array(digest)]
				.map((byte) => byte.toString(16).padStart(2, "0"))
				.join("")}`,
			organizationId: input.organizationId,
			actorId: "inference-admission",
			actorType: "service",
			action: "provider.transition",
			resourceType: "provider_execution",
			resourceId: input.idempotencyKey,
			metadata: { ...step, model: input.model, ordinal: index + 1 },
			ignoreDuplicates: true,
		});
	}
}

/**
 * Read the values of a gateway's extra headers from organization secrets.
 * Returns `ok: false` when one is missing or unreadable (its name comes back in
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
		if (!secret) return { ok: false, missing: name };
		let decrypted: string;
		try {
			decrypted = await decryptSecret(
				masterKey,
				organizationId,
				secret.encryptedValue,
			);
		} catch (error) {
			console.error(
				JSON.stringify({
					event: "gateway_header_secret.decrypt_failed",
					organizationId,
					exception: safeExceptionTopology(error),
				}),
			);
			return { ok: false, missing: name };
		}
		const value = decrypted.replace(/[\r\n]/g, "").trim();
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
	expectedBaseUrl?: string;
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
		(input.expectedBaseUrl !== undefined &&
			found.baseUrl !== input.expectedBaseUrl) ||
		identity.providerOrigin !== input.identity.providerOrigin ||
		identity.deployment !== input.identity.deployment
	)
		return deny(
			"model_route_unavailable",
			"This model's gateway is off, was changed, or no longer lists the model. An organization owner can check it on Settings > Providers.",
		);
	if (!input.masterKey)
		return deny("provider_key_unavailable", KEY_SECRETS_UNAVAILABLE_MESSAGE);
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
	const apiKey = keySecretValue(
		await readKeySecret(input, { secretRef: found.secretRef }),
	);
	if (apiKey.length < 8)
		return deny(
			"provider_key_unavailable",
			unreadableKeyMessage(`${found.provider.name} gateway`),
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
