import type { OrganizationRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { tedixCreditsOff } from "@tedix/api-contract/utils/runner-provider-order";
import { coreDb } from "@tedix/db/core-store/scope";
import { getOrganizationResidencyPolicy } from "@tedix/db/queries/data-residency";
import { getOrganizationRunnerPolicy } from "@tedix/db/queries/runner-policy";
import { AGENT_MEMORY_MANAGED_MODEL } from "@tedix/api-contract/schemas/retrieval-models";
import { env } from "cloudflare:workers";
import {
	admitRetrievalCall,
	recordRetrievalUsage,
	retrievalTokenEstimate,
	type RetrievalAdmission,
	type RetrievalAdmissionEnv,
} from "./retrieval-model-admission";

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

/** The model reads the content and writes a classification and summary. */
function managedMemoryTokens(characters: number) {
	const input = retrievalTokenEstimate(characters);
	return { input, output: Math.min(input, 1_024) };
}

/**
 * Admit one managed Agent Memory `remember` call before any content leaves.
 * The call runs on Tedix's own Workers AI account, so admission keeps it there
 * and reserves its credits, applies the organization's caps and residency, and
 * records the execution against the organization. Returns null (and sends
 * nothing) when the route policy, credits, caps or residency refuse it.
 */
export async function admitManagedAgentMemoryInference(
	organizationId: string,
	characters: number,
): Promise<RetrievalAdmission | null> {
	if (!(await managedAgentMemoryInferenceAllowed(organizationId))) return null;
	const tokens = managedMemoryTokens(characters);
	try {
		return await admitRetrievalCall(env as unknown as RetrievalAdmissionEnv, {
			organizationId,
			surface: "agent_memory_index",
			model: AGENT_MEMORY_MANAGED_MODEL,
			inputTokens: tokens.input,
			outputTokens: tokens.output,
			tedixAccountOnly: true,
		});
	} catch {
		return null;
	}
}

/**
 * Settle an admitted managed call: a call that was never sent returns its
 * reserved credits; a sent one records estimated usage, because the service
 * reports none.
 */
export async function settleManagedAgentMemoryInference(
	admission: RetrievalAdmission,
	usage: { sent: boolean; characters: number; callDurationMs: number },
): Promise<void> {
	const tokens = managedMemoryTokens(usage.characters);
	await recordRetrievalUsage(
		coreDb(env),
		env as unknown as Parameters<typeof recordRetrievalUsage>[1],
		admission,
		{
			sent: usage.sent,
			inputTokens: tokens.input,
			outputTokens: tokens.output,
			callDurationMs: usage.callDurationMs,
		},
	);
}
