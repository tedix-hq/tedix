import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	orderedProviders,
	tedixCreditsOff,
	tedixFallbackAllowed,
} from "@tedix/api-contract/utils/runner-provider-order";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { JEV_MODEL } from "@tedix/workers-ai/jev";

/** One Settings > Providers source a decision may run on, in the order tried. */
export interface DecisionSource {
	id: string;
	kind: "tedix_included" | "api_key";
	/** An own key comes earlier in source order. */
	afterTenant: boolean;
}

/**
 * The Providers sources that can serve a decision model, in source order.
 * Clef runs on Workers AI: an enabled own Workers AI key pays, or Tedix's
 * Cloudflare account while Tedix credits are on (after an own key, only with
 * fallback to Tedix included). TypeSafe Jev runs only on Tedix's Cloudflare
 * account. A source that hides the model is skipped. Admission checks each
 * source again, with residency on the final route and the key's spend limit.
 */
export function planDecisionSources(
	policy: OrganizationRunnerPolicy | null | undefined,
	model: string,
): DecisionSource[] {
	const ownKeys = model !== JEV_MODEL;
	const sources: DecisionSource[] = [];
	let afterTenant = false;
	for (const [id, source] of orderedProviders(
		effectiveProviders(policy),
		policy?.sourceOrder,
	)) {
		if (
			!source.enabled ||
			source.models[model]?.hidden ||
			!source.chatProviders?.includes("workers-ai")
		)
			continue;
		if (source.kind === "api_key") {
			if (!ownKeys || source.apiKey?.vendor !== "workers-ai") continue;
			sources.push({ id, kind: "api_key", afterTenant });
			afterTenant = true;
		} else if (
			source.kind === "tedix_included" &&
			!tedixCreditsOff(policy) &&
			(!afterTenant || tedixFallbackAllowed(policy)) &&
			!sources.some((planned) => planned.kind === "tedix_included")
		)
			sources.push({ id, kind: "tedix_included", afterTenant });
	}
	return sources;
}
