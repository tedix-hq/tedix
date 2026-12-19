import type { ReadyWorkCandidate } from "./scheduler-readiness";

export interface WorkExecutionCluster {
	index: number;
	items: ReadyWorkCandidate[];
	resourceKeys: string[];
}

/**
 * Pack ranked, admission-eligible work into sequential execution waves.
 * Items inside one wave are mutually compatible against the observed remaining
 * pool capacity. Waves are advisory: every start still re-runs admission.
 */
export function planExecutionClusters(
	candidates: readonly ReadyWorkCandidate[],
	maxParallelism: number,
): WorkExecutionCluster[] {
	const boundedParallelism = Math.max(1, Math.min(maxParallelism, 50));
	const clusters: Array<WorkExecutionCluster & { usage: Map<string, number> }> =
		[];
	for (const candidate of candidates) {
		let selected = clusters.find((cluster) => {
			if (cluster.items.length >= boundedParallelism) return false;
			return candidate.resourceClaims.every((claim) => {
				const used = cluster.usage.get(claim.poolId) ?? 0;
				if (claim.allocationMode === "exclusive") return used === 0;
				return claim.reserved + used + claim.quantity <= claim.capacity;
			});
		});
		if (!selected) {
			selected = {
				index: clusters.length + 1,
				items: [],
				resourceKeys: [],
				usage: new Map(),
			};
			clusters.push(selected);
		}
		selected.items.push(candidate);
		for (const claim of candidate.resourceClaims) {
			selected.usage.set(
				claim.poolId,
				(selected.usage.get(claim.poolId) ?? 0) + claim.quantity,
			);
			if (!selected.resourceKeys.includes(claim.resourceKey))
				selected.resourceKeys.push(claim.resourceKey);
		}
		selected.resourceKeys.sort();
	}
	return clusters.map(({ usage: _usage, ...cluster }) => cluster);
}
