import { VENDOR_KEY_ORIGINS } from "@tedix/api-contract/schemas/provider-execution";
import type { CodingRelayVendor } from "@tedix/api-contract/utils/runner-providers";
import type { DbClient } from "@tedix/db/client";
import {
	authorizeRouteResidency,
	DataResidencyError,
	type ResidencyDestination,
} from "./data-residency";

/**
 * Whether the relay can carry a Bedrock key's calls for this model: Anthropic
 * models, as Anthropic Messages on Bedrock's Mantle endpoint, the API chat
 * uses for them. Other Bedrock models need direct AWS credentials.
 */
export function bedrockRelayModel(model: string) {
	return model.startsWith("anthropic.");
}

/** The key or gateway an Attempt's coding route sends its model calls to. */
type CodingRouteTarget = { providerId: string; model: string } & (
	| { vendor: "gateway"; baseUrl: string }
	| { vendor: "azure-openai"; resource: string }
	| { vendor: "aws-bedrock"; region: string; accountId: string }
	| { vendor: Exclude<CodingRelayVendor, "azure-openai"> }
);

/** The vendor's API the relay calls with the organization's key. */
export function relayUpstreamBaseUrl(route: CodingRouteTarget) {
	switch (route.vendor) {
		case "gateway":
			return route.baseUrl;
		case "aws-bedrock":
			return `https://bedrock-mantle.${route.region}.api.aws/anthropic/v1`;
		case "azure-openai":
			return `https://${route.resource}.openai.azure.com/openai/v1`;
		case "google":
			// The Gemini API's OpenAI-compatible Chat Completions.
			return `${VENDOR_KEY_ORIGINS["google-ai-studio"]}/v1beta/openai`;
		default:
			return `${VENDOR_KEY_ORIGINS[route.vendor]}/v1`;
	}
}

/**
 * Where a coding route's calls are processed: the endpoint (with its region),
 * account and model. The relay and direct credentials reach it without
 * Tedix's AI Gateway, so no gateway account sits in between.
 */
function codingRouteDestination(
	route: CodingRouteTarget,
): ResidencyDestination {
	const direct = { gatewayAccountId: null, gatewayId: null };
	switch (route.vendor) {
		case "gateway":
			return {
				...direct,
				provider: "tenant",
				requestModel: `${route.providerId}/${route.model}`,
				providerOrigin: new URL(route.baseUrl).origin,
				providerResource: null,
				deployment: route.model,
			};
		case "azure-openai":
			return {
				...direct,
				provider: "azure-openai",
				requestModel: route.model,
				providerOrigin: `https://${route.resource.toLowerCase()}.openai.azure.com`,
				providerResource: route.resource,
				deployment: route.model,
			};
		case "aws-bedrock":
			return {
				...direct,
				provider: "aws-bedrock",
				requestModel: route.model,
				providerOrigin: bedrockRelayModel(route.model)
					? `https://bedrock-mantle.${route.region}.api.aws`
					: `https://bedrock-runtime.${route.region}.amazonaws.com`,
				providerResource: route.accountId,
				deployment: route.model,
			};
		default: {
			const provider =
				route.vendor === "google" ? "google-ai-studio" : route.vendor;
			return {
				...direct,
				provider,
				requestModel: route.model,
				providerOrigin: VENDOR_KEY_ORIGINS[provider],
				providerResource: null,
				deployment: route.model,
			};
		}
	}
}

/**
 * Why the organization's data residency refuses this coding route for the
 * given kinds of input, or null. An EU-only organization runs an Attempt only
 * on a route whose exact endpoint, account and model are verified EU.
 */
export async function codingRouteResidencyProblem(
	db: DbClient,
	orgId: string,
	route: CodingRouteTarget,
	modalities: ReadonlyArray<"text" | "image" | "unknown">,
	now = Date.now(),
): Promise<string | null> {
	try {
		await authorizeRouteResidency({
			db,
			organizationId: orgId,
			execution: codingRouteDestination(route),
			now,
			modalities,
		});
		return null;
	} catch (error) {
		if (error instanceof DataResidencyError)
			return error.message.slice(error.code.length + 2);
		throw error;
	}
}
