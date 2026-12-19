import {
	gatewayExecutionIdentity,
	gatewayProviderOfRef,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import { gatewayForModelRef } from "@tedix/api-contract/utils/runner-providers";
import type { DbClient } from "@tedix/db/client";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import {
	denyProviderKey,
	type ProviderKeyAdmission,
} from "./provider-key-admission-result";
import {
	KEY_SECRETS_UNAVAILABLE_MESSAGE,
	keySecretValue,
	readKeySecret,
	resolveGatewayHeaders,
	unreadableKeyMessage,
} from "./provider-key-secrets";
import { gatewaySpendLimitRefusal } from "./provider-key-spend-limit";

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
		return denyProviderKey(
			"model_route_unavailable",
			"This model's gateway is off, was changed, or no longer lists the model. An organization owner can check it on Settings > Providers.",
		);
	if (!input.masterKey)
		return denyProviderKey(
			"provider_key_unavailable",
			KEY_SECRETS_UNAVAILABLE_MESSAGE,
		);
	const overLimit = await gatewaySpendLimitRefusal(input, found);
	if (overLimit) return overLimit;
	const apiKey = keySecretValue(
		await readKeySecret(input, { secretRef: found.secretRef }),
	);
	if (apiKey.length < 8)
		return denyProviderKey(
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
		return denyProviderKey(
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
