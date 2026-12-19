import type { DbClient } from "@tedix/db/client";
import {
	type ActiveDelegationEntrustmentProjection,
	getActiveDelegationEntrustmentProjections,
} from "@tedix/db/queries/earned-delegation/entrustment-projections";

export type DelegationEntrustmentProjection = Omit<
	ActiveDelegationEntrustmentProjection,
	"tediId"
>;

/** Group current entrustments for capability cards without caching expiring grants. */
export async function loadTediEntrustments(
	db: DbClient,
	organizationId: string,
	tediIds: string[],
): Promise<Map<string, DelegationEntrustmentProjection[]>> {
	const rows = await getActiveDelegationEntrustmentProjections(db, {
		organizationId,
		tediIds,
		now: new Date().toISOString(),
	});
	const byTedi = new Map<string, DelegationEntrustmentProjection[]>();
	for (const { tediId, ...projection } of rows) {
		const current = byTedi.get(tediId) ?? [];
		current.push(projection);
		byTedi.set(tediId, current);
	}
	return byTedi;
}
