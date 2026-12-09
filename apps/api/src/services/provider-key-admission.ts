import {
	bedrockExecutionIdentity,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import type { AuthorizeRuntimeInferenceResponse } from "@tedix/api-contract/schemas/runtime-entitlements";
import {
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
	| {
			kind: "key";
			providerKeyId: string;
			identity: ProviderExecutionIdentity;
			awsCredentials: { accessKeyId: string; secretAccessKey: string };
	  };

const deny = (code: Denied["code"], message: string): ProviderKeyAdmission => ({
	kind: "denied",
	response: { allowed: false, code, message, entitlement: null },
});

const usd = (value: number) =>
	`$${value < 1 ? value.toFixed(4).replace(/0{1,2}$/, "") : value.toFixed(2)}`;

/**
 * The organization's own Amazon Bedrock key (Settings > Providers), when one
 * is on. Every Bedrock call of the organization then runs on that key in its
 * region and AWS account, is paid by the organization (no Tedix credits) and
 * counts against the provider's monthly spend limit. A key that cannot be
 * used refuses the call instead of falling back to Tedix's account.
 */
export async function admitProviderKey(input: {
	db: DbClient;
	masterKey: string | undefined;
	organizationId: string;
	identity: ProviderExecutionIdentity;
	now: number;
}): Promise<ProviderKeyAdmission> {
	if (input.identity.provider !== "aws-bedrock") return { kind: "none" };
	const providers = await getOrganizationProviders(
		input.db,
		input.organizationId,
	);
	const found = providerKeyFor(providers, "aws-bedrock");
	if (!found) return { kind: "none" };
	const { provider } = found;
	const key = provider.apiKey!;
	if (!key.accountId || !key.region || !input.masterKey)
		return deny(
			"provider_key_unavailable",
			`Test the ${provider.name} key on Settings > Providers before Tedix can use it.`,
		);
	const limit = provider.monthlySpendLimitUsd;
	if (limit !== undefined) {
		const since = providerKeySpendMonthStart(new Date(input.now));
		const spent = await sumProviderKeySpend(input.db, {
			organizationId: input.organizationId,
			provider: "aws-bedrock",
			providerResource: key.accountId,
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
	const credentials = secret
		? parseAwsKeySecret(
				await decryptSecret(
					input.masterKey,
					input.organizationId,
					secret.encryptedValue,
				),
			)
		: null;
	if (!credentials)
		return deny(
			"provider_key_unavailable",
			`The ${provider.name} key is missing or unreadable. Replace it on Settings > Providers.`,
		);
	return {
		kind: "key",
		providerKeyId: found.id,
		awsCredentials: credentials,
		identity: bedrockExecutionIdentity({
			account: key.accountId,
			region: key.region,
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
