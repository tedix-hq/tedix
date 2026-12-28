import {
	parseKernelGovernancePolicy,
	platformAutonomyOptedOut,
} from "@tedix/api-contract/utils/kernel-write-approval";
import type { DbClient } from "@tedix/db/client";
import {
	getActiveOrganizationPolicyPack,
	getActivePolicyPackDefinition,
} from "@tedix/db/queries/kernel-runtime-support";
import { markRowsRead } from "@tedix/db/queries/read-marks";
import { readDelegationAutonomyLessons } from "@tedix/db/queries/work-items/delegation-autonomy";
import type {
	CacheTrace,
	KernelContextCache,
} from "../../../kernel/context-cache";
import {
	type DispatchPolicyLayer,
	parseDispatchPolicyLayer,
} from "./dispatch-policy";

/** A well-typed per-tedi override wins; unknown policy requires approval. */
export function deriveRequiresApproval(
	definition: Record<string, unknown> | null | undefined,
	governanceOverride?: { requiresApproval?: boolean } | null,
): boolean {
	if (
		governanceOverride !== null &&
		governanceOverride !== undefined &&
		typeof governanceOverride === "object" &&
		typeof governanceOverride.requiresApproval === "boolean"
	) {
		return governanceOverride.requiresApproval;
	}

	const governance = definition?.governancePolicy;
	if (!governance || typeof governance !== "object") return true;
	const gov = governance as Record<string, unknown>;
	if (gov.autoDispatch === true) return false;
	if (gov.autoApprove === true) return false;
	if (gov.requiresApproval === false) return false;
	return true;
}

/** Matches the runtime's fan-out fallback when a pack sets no budget. */
export const DEFAULT_DELEGATION_CONCURRENCY = 2;
const MAX_DELEGATION_CONCURRENCY = 8;

/** Concurrent delegated runs a tedi accepts, bounded as in the runtime. */
export function parseDelegationConcurrency(
	definition: Record<string, unknown> | null | undefined,
): number {
	const value = definition?.workItemConcurrency;
	return typeof value === "number" && Number.isFinite(value) && value >= 1
		? Math.min(Math.floor(value), MAX_DELEGATION_CONCURRENCY)
		: DEFAULT_DELEGATION_CONCURRENCY;
}

/**
 * Read the organization layer of session→tedi→org dispatch policy.
 * No saved policy leaves the layer absent. A pack that cannot be read, or
 * unavailable correction lessons, denies autonomy so a person is asked.
 */
export async function readOrgDispatchPolicyLayer(
	db: DbClient,
	organizationId: string,
	cache?: { cache: KernelContextCache; trace?: CacheTrace },
): Promise<DispatchPolicyLayer | null> {
	try {
		const read = () => getActivePolicyPackDefinition(db, organizationId);
		const definition = await (cache
			? cache.cache.read(organizationId, "orgPolicyPack", read, cache.trace)
			: read());
		// Read tracking: stamp the org pack row this layer was read from. The
		// system-default fallback has no org-owned row to mark. Best-effort —
		// a failed mark lookup must not change the fail-soft layer result.
		if (definition) {
			try {
				const packId = cache
					? await cache.cache.read(
							organizationId,
							"orgPolicyPackId",
							async () =>
								(await getActiveOrganizationPolicyPack(db, organizationId))
									?.id ?? null,
							cache.trace,
						)
					: ((await getActiveOrganizationPolicyPack(db, organizationId))?.id ??
						null);
				if (packId)
					await markRowsRead(db, organizationId, "policy_pack", [packId]);
			} catch {
				// Read marks never fail the read they rode in on.
			}
		}
		const parsedLayer = parseDispatchPolicyLayer(definition?.gatingPolicy);
		const layer = platformAutonomyOptedOut(definition?.governancePolicy)
			? { ...parsedLayer, platformAutonomy: false as const }
			: parsedLayer;
		const autonomy = parseKernelGovernancePolicy(
			definition?.governancePolicy,
		).autonomy;
		if (!autonomy) return layer;
		try {
			return {
				...layer,
				autonomy: {
					...autonomy,
					askForClasses: [
						...(autonomy.askForClasses ?? []),
						...(await readDelegationAutonomyLessons(db, organizationId)),
					],
				},
			};
		} catch {
			return {
				effect: "deny",
				reason: "autonomy correction lessons are unavailable",
			};
		}
	} catch {
		return {
			effect: "deny",
			reason: "the organization's approval settings could not be read",
			platformAutonomy: false,
		};
	}
}
