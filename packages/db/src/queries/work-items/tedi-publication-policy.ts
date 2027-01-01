import { dispatchPolicyEffect } from "@tedix/api-contract/utils/dispatch-policy-effect";
import {
	parseKernelGovernancePolicy,
	platformAutonomyOptedOut,
} from "@tedix/api-contract/utils/kernel-write-approval";
import type { DbClient } from "../../client";
import { getActivePolicyPackDefinition } from "../kernel-runtime-support";
import { readDelegationAutonomyLessons } from "./delegation-autonomy";

const HANDOFF_CLASS = "delegation:cloud-push-handoff";

/**
 * Whether the organization currently lets tedis work on their own, which a
 * publication without a person needs. A read that fails throws, so the caller
 * never publishes on an unknown answer.
 */
export async function organizationLetsTedisPublish(
	db: DbClient,
	organizationId: string,
	autonomyClass?: string,
): Promise<boolean> {
	const definition = await getActivePolicyPackDefinition(db, organizationId);
	if (platformAutonomyOptedOut(definition?.governancePolicy)) return false;
	const gating = definition?.gatingPolicy;
	if (
		gating &&
		typeof gating === "object" &&
		!Array.isArray(gating) &&
		dispatchPolicyEffect(gating as Record<string, unknown>) === "deny"
	)
		return false;
	const autonomy = parseKernelGovernancePolicy(
		definition?.governancePolicy,
	).autonomy;
	if (autonomy?.maxRisk !== "high") return false;
	const asks = [
		...(autonomy.askForClasses ?? []),
		...(await readDelegationAutonomyLessons(db, organizationId)),
	];
	return !asks.some(
		(name) => name === "*" || name === autonomyClass || name === HANDOFF_CLASS,
	);
}
