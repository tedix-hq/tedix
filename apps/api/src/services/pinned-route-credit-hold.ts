import { laneDispatchModelRequirement } from "@tedix/api-contract/schemas/work-execution";
import { describeCreditPool } from "@tedix/api-contract/utils/credit-pool-pacing";
import { routeCreditPoolId } from "@tedix/api-contract/utils/runner-provider-resolution";
import { getOrganizationProviders } from "@tedix/db/queries/runner-policy";
import type { WorkItem } from "@tedix/db/schema/work-items";
import type { BaseContext } from "../rpc/orpc";
import { readProviderCreditUsage } from "./provider-credit-usage";

/**
 * Why Work pinned to one model cannot start on its credit pool now, or null.
 * The routing choice holds every other route on the pool; a pinned route never
 * asks for one, and own-key Work is always pinned unless a menu lists the key.
 * Runners recheck a detail that starts with "Waiting." without preparing a
 * checkout first.
 */
export async function pinnedRouteCreditHold(
	context: BaseContext,
	workItem: Pick<WorkItem, "orgId" | "metadata">,
	now = Date.now(),
): Promise<string | null> {
	const pin = laneDispatchModelRequirement(workItem.metadata?.laneDispatch);
	if (!pin?.executor || !pin.model) return null;
	const providers = await getOrganizationProviders(context.db, workItem.orgId);
	const poolId = routeCreditPoolId(providers, {
		tool: pin.executor,
		model: pin.model,
	});
	if (!poolId) return null;
	const pool = (
		await readProviderCreditUsage(context, workItem.orgId, providers, now)
	).find((reading) => reading.id === poolId);
	if (!pool || pool.constraint === "available") return null;
	return `Waiting. ${describeCreditPool(pool)}. This Work is pinned to ${pin.model}, which spends those credits. It starts when the pool has room; change the pin to run it on another provider.`;
}
