import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import {
	effectiveProviders,
	tedixCreditsOff,
} from "@tedix/api-contract/utils/runner-providers";
import { coreDb } from "@tedix/db/core-store/scope";
import { getOrganizationResidencyPolicy } from "@tedix/db/queries/data-residency";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { env } from "cloudflare:workers";

/**
 * Agent Memory's binding always uses its managed Workers AI route; it cannot
 * consume an organization's own Workers AI key or an alternate model route.
 */
export function managedAgentMemoryRouteAllowed(
	policy: OrganizationRunnerPolicy | null | undefined,
	residencyMode: string | null | undefined,
): boolean {
	if (residencyMode !== "unrestricted" || tedixCreditsOff(policy)) return false;

	const providers = effectiveProviders(policy);
	const workersAi = providers["workers-ai"];
	if (
		!workersAi?.enabled ||
		workersAi.kind !== "tedix_included" ||
		!workersAi.chatProviders?.includes("workers-ai")
	)
		return false;

	return !Object.values(providers).some(
		(provider) =>
			provider.enabled &&
			provider.kind === "api_key" &&
			provider.apiKey?.vendor === "workers-ai",
	);
}

/** Fail closed when the managed destination cannot be matched to current policy. */
export async function managedAgentMemoryInferenceAllowed(
	organizationId: string,
): Promise<boolean> {
	if (!organizationId.trim()) return false;
	try {
		const db = coreDb(env);
		const [runnerPolicy, residencyPolicy] = await Promise.all([
			getOrganizationRunnerPolicy(db, organizationId),
			getOrganizationResidencyPolicy(db, organizationId),
		]);
		return managedAgentMemoryRouteAllowed(
			runnerPolicy,
			residencyPolicy?.mode ?? "unrestricted",
		);
	} catch {
		return false;
	}
}
