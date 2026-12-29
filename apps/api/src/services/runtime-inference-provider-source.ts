import {
	ownModelGoneText,
	type OwnKeyFallback,
} from "@tedix/api-contract/schemas/model-fallback";
import { parseModelRef } from "@tedix/api-contract/schemas/model-catalog";
import {
	AZURE_ORGANIZATION_KEY_RESOURCE,
	WORKERS_AI_ORGANIZATION_KEY_ACCOUNT,
	bedrockExecutionIdentity,
	freezeProviderExecutionIdentity,
	gatewayProviderOfRef,
	type ProviderExecutionIdentity,
} from "@tedix/api-contract/schemas/provider-execution";
import type {
	AuthorizeRuntimeInferenceInput,
	AuthorizeRuntimeInferenceResponse,
} from "@tedix/api-contract/schemas/runtime-entitlements";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { gatewayForModelRef } from "@tedix/api-contract/utils/runner-providers";
import {
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-provider-order";
import type { DbClient } from "@tedix/db/client";
import type { InferenceReads } from "@tedix/db/queries/billing/inference-reads";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import type { BedrockEnv } from "@tedix/workers-ai/gateway-transport";
import { authorizeDataResidency } from "./data-residency";
import { admitGatewayProvider } from "./gateway-provider-admission";
import { admitProviderKey } from "./provider-key-admission";
import type { ProviderKeyAdmission } from "./provider-key-admission-result";
import { recordProviderTransitions } from "./provider-transitions";

export type InferenceProviderSource = {
	id: string;
	modelRef: string;
	kind: "tedix_included" | "api_key" | "gateway";
	afterTenant: boolean;
	gatewayBaseUrl?: string;
};

type ProviderResolution =
	| Extract<AuthorizeRuntimeInferenceResponse, { allowed: false }>
	| {
			allowed: true;
			identity: ProviderExecutionIdentity;
			residency: Awaited<ReturnType<typeof authorizeDataResidency>>;
			modality: "image" | "text" | "unknown";
			directVendorKey: boolean;
			ownKey: Extract<ProviderKeyAdmission, { kind: "key" }> | null;
			resolvePlatformBedrock: boolean;
			ownKeyFallback?: OwnKeyFallback;
	  };

export async function resolveRuntimeInferenceProvider(
	input: {
		db: DbClient;
		residencyDb: DbClient;
		env: BedrockEnv & { SECRETS_MASTER_KEY?: string };
		request: Pick<
			AuthorizeRuntimeInferenceInput,
			"organizationId" | "idempotencyKey" | "metadata"
		>;
		now: number;
		reads?: InferenceReads;
		enterPhase: (phase: "provider_key") => void;
	} & (
		| { plane: "remote_runtime" }
		| {
				plane: "organization_kernel" | "workspace_object";
				providerSource?: InferenceProviderSource;
		  }
	),
	identity: ProviderExecutionIdentity,
): Promise<ProviderResolution> {
	const { residencyDb, now, enterPhase } = input;
	// The organization's own endpoint is reachable only as a gateway on
	// Settings > Providers, where its base URL, key, monthly limit and
	// fallback rules apply. A tenant call naming anything else (such as a
	// model-route capability hop) is refused before any key is read.
	const gatewayCall =
		identity.provider === "tenant" &&
		gatewayProviderOfRef(identity.requestModel) !== null;
	if (identity.provider === "tenant" && !gatewayCall)
		return {
			allowed: false,
			code: "model_route_unavailable",
			message:
				"Organization endpoints run only as gateways on Settings > Providers.",
			entitlement: null,
		};
	let pinnedKey: string | null = null;
	let tedixSource = false;
	if (input.plane !== "remote_runtime" && input.providerSource) {
		const { id, modelRef, kind, afterTenant, gatewayBaseUrl } =
			input.providerSource;
		const model = parseModelRef(modelRef);
		const policy = await getOrganizationRunnerPolicy(
			residencyDb,
			input.request.organizationId,
		);
		const providers = effectiveProviders(policy);
		const source = providers[id];
		const gatewayModel = gatewayCall && gatewayProviderOfRef(modelRef) === id;
		const slug = gatewayModel ? identity.deployment : model?.modelId;
		tedixSource = source?.kind === "tedix_included";
		if (
			!model ||
			!slug ||
			!source?.enabled ||
			source.kind !== kind ||
			source.models[slug]?.hidden ||
			(gatewayModel
				? source.kind !== "gateway" ||
					identity.requestModel !== modelRef ||
					gatewayForModelRef(providers, modelRef)?.baseUrl !== gatewayBaseUrl
				: !source.chatProviders?.includes(model.provider) ||
					slug !== identity.requestModel ||
					identity.provider !==
						(model.provider === "google"
							? "google-ai-studio"
							: model.provider)) ||
			(tedixSource &&
				(tedixCreditsOff(policy) ||
					(afterTenant && !tedixFallbackAllowed(policy))))
		)
			return {
				allowed: false,
				code: "model_route_unavailable",
				entitlement: null,
			};
		if (source.kind === "api_key") pinnedKey = id;
	}
	const modality =
		input.request.metadata?.residencyModality === "image"
			? "image"
			: input.request.metadata?.residencyModality === "text"
				? "text"
				: "unknown";
	const directVendorKey =
		identity.transportKind === "direct-https" &&
		(identity.provider === "anthropic" ||
			identity.provider === "openai" ||
			identity.provider === "google-ai-studio");
	const directBedrock =
		identity.provider === "aws-bedrock" &&
		identity.transportKind === "direct-https";
	let residency =
		identity.provider === "tenant" ||
		identity.provider === "azure-openai" ||
		pinnedKey ||
		directVendorKey ||
		directBedrock
			? null
			: await authorizeDataResidency({
					db: residencyDb,
					organizationId: input.request.organizationId,
					execution: identity,
					masterKey: input.env.SECRETS_MASTER_KEY,
					now,
					modality,
				});
	if (residency)
		identity = freezeProviderExecutionIdentity(residency.member.execution);
	enterPhase("provider_key");
	// Cloudflare AI Search embeds inside Tedix's own account and cannot use
	// an organization's key, so such a call is admitted on Tedix's account
	// (credits-off and caps still apply). Only the in-API kernel may ask.
	const tedixAccountOnly =
		input.plane === "organization_kernel" &&
		input.request.metadata?.tedixAccountOnly === true;
	const providerKey =
		residency || tedixSource || tedixAccountOnly
			? null
			: await (gatewayCall ? admitGatewayProvider : admitProviderKey)({
					db: residencyDb,
					masterKey: input.env.SECRETS_MASTER_KEY,
					organizationId: input.request.organizationId,
					identity,
					now,
					runnerPolicy: input.reads?.runnerPolicy,
					expectedBaseUrl:
						input.plane !== "remote_runtime"
							? input.providerSource?.gatewayBaseUrl
							: undefined,
					// A call pinned to one own key (its provider id) stays on it.
					pin:
						pinnedKey ??
						(typeof input.request.metadata?.providerKeyId === "string"
							? input.request.metadata.providerKeyId
							: null),
				});
	if (providerKey?.transitions?.length)
		await recordProviderTransitions(input.db, {
			organizationId: input.request.organizationId,
			idempotencyKey: input.request.idempotencyKey,
			model: identity.requestModel,
			transitions: providerKey.transitions,
		});
	if (providerKey?.kind === "denied") return providerKey.response;
	const ownKey = providerKey?.kind === "key" ? providerKey : null;
	if (!ownKey && !gatewayCall) {
		const ref = `${identity.provider === "google-ai-studio" ? "google" : identity.provider}/${identity.requestModel}`;
		const requireOwn =
			input.plane === "workspace_object"
				? input.request.metadata?.requireOwn === true
				: input.plane === "remote_runtime" &&
					(
						await (input.reads?.runnerPolicy ??
							getOrganizationRunnerPolicy(
								residencyDb,
								input.request.organizationId,
							))
					)?.newChatModelRef === ref;
		if (requireOwn)
			return {
				allowed: false,
				code: "provider_key_unavailable",
				message: ownModelGoneText(ref),
				entitlement: null,
			};
	}
	if ((pinnedKey || directVendorKey) && !ownKey)
		return {
			allowed: false,
			code: "provider_key_unavailable",
			entitlement: null,
		};
	if (ownKey) identity = freezeProviderExecutionIdentity(ownKey.identity);
	// Only Providers can authorize direct Azure. Platform Azure needs its gateway.
	if (
		identity.provider === "azure-openai" &&
		!ownKey &&
		(identity.providerResource === AZURE_ORGANIZATION_KEY_RESOURCE ||
			identity.transportKind === "direct-https")
	)
		return {
			allowed: false,
			code: "provider_key_unavailable",
			message:
				"Azure OpenAI models run here only on your organization's own Azure OpenAI key. An organization owner can add one on Settings > Providers.",
			entitlement: null,
		};
	if (identity.provider === "azure-openai" && !ownKey) {
		residency = await authorizeDataResidency({
			db: residencyDb,
			organizationId: input.request.organizationId,
			execution: identity,
			masterKey: input.env.SECRETS_MASTER_KEY,
			now,
			modality,
		});
		if (residency)
			identity = freezeProviderExecutionIdentity(residency.member.execution);
	}
	// Likewise Workers AI without Tedix's account.
	if (
		identity.provider === "workers-ai" &&
		identity.gatewayAccountId === WORKERS_AI_ORGANIZATION_KEY_ACCOUNT
	)
		return {
			allowed: false,
			code: "provider_key_unavailable",
			message:
				"This Workers AI model runs here only on your organization's own Cloudflare Workers AI key. An organization owner can add one on Settings > Providers.",
			entitlement: null,
		};
	if (
		directBedrock &&
		(!ownKey || !("awsCredentials" in ownKey) || !ownKey.awsCredentials)
	)
		return {
			allowed: false,
			code: "provider_key_unavailable",
			message:
				"Amazon Bedrock needs your organization's own Amazon Bedrock key when Tedix's AI Gateway is unavailable.",
			entitlement: null,
		};
	const resolvePlatformBedrock =
		!ownKey &&
		!residency &&
		identity.provider === "aws-bedrock" &&
		input.plane === "remote_runtime" &&
		input.request.metadata?.resolveBedrockRoute === true;
	if (resolvePlatformBedrock) {
		const account = input.env.AWS_BEDROCK_ACCOUNT_ID?.trim();
		const region = input.env.AWS_BEDROCK_REGION?.trim();
		if (!account || !region)
			return {
				allowed: false,
				code: "model_route_unavailable",
				message: "Platform Bedrock needs a configured AWS account and region.",
				entitlement: null,
			};
		identity = bedrockExecutionIdentity({
			account,
			region,
			model: identity.requestModel,
			gatewayAccountId: identity.gatewayAccountId!,
			gatewayId: identity.gatewayId!,
			transportKind:
				identity.transportKind === "gateway-binding" ? "binding" : "https",
		});
	}
	return {
		allowed: true,
		identity,
		residency,
		modality,
		directVendorKey,
		ownKey,
		resolvePlatformBedrock,
		...(providerKey?.kind === "none" && providerKey.ownKeyFallback
			? { ownKeyFallback: providerKey.ownKeyFallback }
			: {}),
	};
}
