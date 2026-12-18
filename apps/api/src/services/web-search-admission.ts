import type { WebSearchProvider } from "@tedix/api-contract/schemas/web-search";
import {
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-provider-order";
import type { DbClient } from "@tedix/db/client";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { safeExceptionTopology } from "../lib/safe-log-metadata";
import { DataResidencyError } from "./data-residency";
import { requireUnrestrictedModelEgress } from "./unrouted-model-egress";

type OwnSearchProvider = Exclude<WebSearchProvider, "ai-gateway">;

export type WebSearchRoute =
	| {
			payer: "tedix";
			provider: "ai-gateway";
			gatewayId: string;
			binding: Pick<Ai, "websearch" | "aiGatewayLogId">;
	  }
	| { payer: "tenant"; provider: OwnSearchProvider; token: string };

export type WebSearchAdmission =
	| { allowed: true; route: WebSearchRoute }
	| { allowed: false; message: string };

/** The native binding searches only through a gateway in Tedix's account. */
export async function admitWebSearchRoute(input: {
	db: DbClient;
	env: Pick<CloudflareEnv, "AI" | "AI_GATEWAY_LLM_ID">;
	organizationId: string;
	provider: WebSearchProvider;
	afterTenant: boolean;
	resolveCredential: (provider: OwnSearchProvider) => Promise<string | null>;
}): Promise<WebSearchAdmission> {
	const { db, env, organizationId, provider, afterTenant } = input;
	if (provider === "ai-gateway") {
		const policy = await getOrganizationRunnerPolicy(db, organizationId);
		if (tedixCreditsOff(policy))
			return {
				allowed: false,
				message:
					"This organization uses its own providers only. An organization owner can connect Tavily or Firecrawl for web search, or turn Tedix credits back on in Settings > Providers.",
			};
		if (afterTenant && !tedixFallbackAllowed(policy))
			return {
				allowed: false,
				message:
					"The organization's search provider is unavailable, and its Providers settings do not allow fallback to Tedix credits.",
			};
	}

	try {
		await requireUnrestrictedModelEgress(db, organizationId, "Web search", {
			admitted: true,
		});
	} catch (error) {
		if (!(error instanceof DataResidencyError)) throw error;
		return { allowed: false, message: error.message };
	}

	if (provider === "ai-gateway") {
		const gatewayId = env.AI_GATEWAY_LLM_ID?.trim();
		const binding = env.AI;
		if (
			binding &&
			typeof binding.websearch === "function" &&
			gatewayId &&
			gatewayId !== "configured-via-private-overlay"
		)
			return {
				allowed: true,
				route: { payer: "tedix", provider, gatewayId, binding },
			};
		return {
			allowed: false,
			message: "Web search is not available on this deployment.",
		};
	}

	try {
		const token = await input.resolveCredential(provider);
		if (token)
			return { allowed: true, route: { payer: "tenant", provider, token } };
	} catch (error) {
		console.warn("[web-search] credential unavailable", {
			organizationId,
			provider,
			exception: safeExceptionTopology(error),
		});
	}
	return {
		allowed: false,
		message:
			"Web search could not use the organization's configured search connection.",
	};
}
