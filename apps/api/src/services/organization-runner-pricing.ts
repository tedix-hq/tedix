import { platformRunnerPolicy } from "@tedix/api-contract/schemas/runner-policy";
import { effectiveProviders } from "@tedix/api-contract/utils/runner-provider-resolution";
import { isD1CoreStore } from "@tedix/db/core-store/scope";
import { listRunnerPolicyRevisions } from "@tedix/db/queries/runner-policy";
import { resolveFleetAuthorityDb } from "../lib/fleet-authority";
import type { BaseContext } from "../rpc/orpc";

export function rateAuthorityDb(context: BaseContext) {
	if (context.env?.TEDIX_FLEET_AUTHORITY_MODE === "co-located") {
		try {
			return resolveFleetAuthorityDb(context.env);
		} catch {
			if (context.db) return context.db;
		}
	}
	return resolveFleetAuthorityDb(context.env);
}

export async function readOrganizationRunnerPolicy(
	context: BaseContext,
	organizationId: string | null | undefined,
) {
	if (!organizationId || !context.db || isD1CoreStore(context.env))
		return undefined;
	try {
		const [current] = await listRunnerPolicyRevisions(
			context.db,
			organizationId,
			1,
		);
		// An organization without a revision inherits the platform's pricing.
		return current?.policy ?? platformRunnerPolicy;
	} catch {
		// Unreachable policy store must not block telemetry or settlement.
	}
	return undefined;
}

export async function readOrganizationProviders(
	context: BaseContext,
	organizationId: string | null | undefined,
) {
	return effectiveProviders(
		await readOrganizationRunnerPolicy(context, organizationId),
	);
}

export async function readOrganizationAttemptPricing(
	context: BaseContext,
	organizationId: string | null | undefined,
) {
	const policy = await readOrganizationRunnerPolicy(context, organizationId);
	return policy?.routing?.attemptPricing;
}
